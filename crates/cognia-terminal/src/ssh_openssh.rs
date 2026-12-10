//! Opt-in Desktop System OpenSSH transport (D1.3).
//!
//! Keeps `russh` as the default in-process engine while giving desktop users
//! full compatibility with legacy RSA file keys, `@cert-authority` host
//! certificates, FIDO2/`sk-*` security keys, Kerberos/GSSAPI, and complex
//! `~/.ssh/config` `Include`/`Match` directives by delegating to the system
//! `ssh` binary with `ControlMaster` connection multiplexing.
//!
//! Security invariants mirrored from `crate::ssh`:
//! - All `-L`, `-R`, and `-D` forwards are unconditionally bound to `127.0.0.1`.
//! - Host keys default to `StrictHostKeyChecking=yes` under `Strict` policy.
//! - Passwords are NEVER placed on argv or environment variables.
//! - User-controlled host/user strings are rejected for leading `-` option
//!   injection and separated with `--`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::replay::ReplayBuffer;
use crate::session::{EventSink, SpawnRequest};
use crate::ssh::{
    HostKeyTrustPolicy, HostedSshSpawn, SshAuthMethod, SshExecError, SshExecOutput,
    SshSpawnRequest, SshTerminalSession,
};
use crate::ssh_forward::{ForwardRegistry, FORWARD_BIND_ADDRESS};

/// Result of probing whether system OpenSSH (`ssh`) is available on `PATH`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSshProbe {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

/// Locate the system `ssh` binary on `PATH`.
pub fn locate_ssh_binary(path_var: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let path_var = path_var?;
    let names: &[&str] = if cfg!(windows) {
        &["ssh.exe", "ssh"]
    } else {
        &["ssh"]
    };
    std::env::split_paths(path_var)
        .filter(|dir| !dir.as_os_str().is_empty())
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .find(|candidate| candidate.is_file())
}

/// Probe for system `ssh` and its version string (never opens a network socket).
pub async fn probe_openssh() -> OpenSshProbe {
    probe_openssh_with(std::env::var_os("PATH").as_deref()).await
}

pub async fn probe_openssh_with(path_var: Option<&std::ffi::OsStr>) -> OpenSshProbe {
    let Some(path) = locate_ssh_binary(path_var) else {
        return OpenSshProbe {
            available: false,
            path: None,
            version: None,
        };
    };
    let mut cmd = Command::new(&path);
    cmd.arg("-V")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let version = match tokio::time::timeout(Duration::from_secs(3), cmd.output()).await {
        Ok(Ok(out)) => {
            // OpenSSH writes `OpenSSH_9.x...` to stderr.
            let stderr = String::from_utf8_lossy(&out.stderr);
            let stdout = String::from_utf8_lossy(&out.stdout);
            let source = if stderr.trim().is_empty() {
                stdout.as_ref()
            } else {
                stderr.as_ref()
            };
            source
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(str::to_string)
        }
        _ => None,
    };
    OpenSshProbe {
        available: true,
        path: Some(path.to_string_lossy().into_owned()),
        version,
    }
}

fn validate_openssh_token(label: &str, value: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(format!("invalid OpenSSH {label}: {value}"));
    }
    Ok(())
}

/// Compute a private `0o700` runtime directory for OpenSSH `ControlPath` sockets.
pub fn control_socket_dir() -> Result<PathBuf, String> {
    let base = dirs::runtime_dir()
        .or_else(dirs::cache_dir)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("cognia-ssh-cm");
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("failed to create OpenSSH control dir: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// Build safe `ssh` argv for either an interactive PTY session or a non-interactive exec.
pub fn build_openssh_args(
    req: &SshSpawnRequest,
    control_dir: &Path,
    known_hosts_path: &Path,
    interactive_tty: bool,
    include_forwards: bool,
) -> Result<Vec<String>, String> {
    req.validate()?;
    validate_openssh_token("host", &req.host)?;
    validate_openssh_token("username", &req.username)?;
    for hop in &req.jump_chain {
        validate_openssh_token("jump host", &hop.host)?;
        validate_openssh_token("jump username", &hop.username)?;
    }

    let mut args = Vec::new();
    // Connection multiplexing (Unix supports Unix-domain ControlMaster sockets).
    #[cfg(unix)]
    {
        let control_path = control_dir.join("cm-%C");
        args.push("-o".into());
        args.push("ControlMaster=auto".into());
        args.push("-o".into());
        args.push("ControlPersist=300".into());
        args.push("-o".into());
        args.push(format!("ControlPath={}", control_path.display()));
    }
    #[cfg(not(unix))]
    let _ = control_dir;

    args.push("-o".into());
    args.push(format!("UserKnownHostsFile={}", known_hosts_path.display()));
    args.push("-o".into());
    args.push(match req.host_key_trust_policy {
        HostKeyTrustPolicy::Strict => "StrictHostKeyChecking=yes".into(),
        HostKeyTrustPolicy::AutoLearn => "StrictHostKeyChecking=accept-new".into(),
    });
    args.push("-o".into());
    args.push("ServerAliveInterval=30".into());
    args.push("-o".into());
    args.push("ServerAliveCountMax=3".into());
    args.push("-o".into());
    args.push("ExitOnForwardFailure=no".into());

    if !interactive_tty {
        // Non-interactive exec must never hang waiting for a terminal prompt.
        args.push("-o".into());
        args.push("BatchMode=yes".into());
        args.push("-T".into());
    } else {
        args.push("-tt".into());
    }

    args.push("-p".into());
    args.push(req.port.to_string());

    if req.auth_method == SshAuthMethod::PrivateKey {
        if let Some(key_path) = req
            .private_key_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            args.push("-i".into());
            args.push(key_path.to_string());
        }
    }

    if !req.jump_chain.is_empty() {
        let hops: Vec<String> = req
            .jump_chain
            .iter()
            .map(|hop| format!("{}@{}:{}", hop.username.trim(), hop.host.trim(), hop.port))
            .collect();
        args.push("-J".into());
        args.push(hops.join(","));
    }

    if let Some(proxy_cmd) = req
        .proxy_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if proxy_cmd.contains('\n') || proxy_cmd.contains('\r') {
            return Err("OpenSSH ProxyCommand must not contain newlines".into());
        }
        args.push("-o".into());
        args.push(format!("ProxyCommand={proxy_cmd}"));
    }

    if include_forwards {
        for rule in req.local_forwards.iter().filter(|r| r.enabled) {
            args.push("-L".into());
            args.push(format!(
                "{FORWARD_BIND_ADDRESS}:{}:{}:{}",
                rule.local_port,
                rule.remote_host.trim(),
                rule.remote_port
            ));
        }
        for rule in req.remote_forwards.iter().filter(|r| r.enabled) {
            args.push("-R".into());
            args.push(format!(
                "{FORWARD_BIND_ADDRESS}:{}:{}:{}",
                rule.remote_port,
                rule.local_host.trim(),
                rule.local_port
            ));
        }
        for rule in req.dynamic_forwards.iter().filter(|r| r.enabled) {
            args.push("-D".into());
            args.push(format!("{FORWARD_BIND_ADDRESS}:{}", rule.local_port));
        }
    }

    args.push("--".into());
    args.push(format!("{}@{}", req.username.trim(), req.host.trim()));
    Ok(args)
}

/// Execute a single bounded command via the system `ssh` binary (reusing
/// `ControlMaster` when available).
pub async fn exec_via_openssh(
    req: &SshSpawnRequest,
    known_hosts_path: &Path,
    command: &str,
    stdin_bytes: &[u8],
    wait: Duration,
    max_output_bytes: usize,
) -> Result<SshExecOutput, SshExecError> {
    let binary = locate_ssh_binary(std::env::var_os("PATH").as_deref()).ok_or_else(|| {
        SshExecError::NotSent("system OpenSSH (`ssh`) was not found in PATH".into())
    })?;
    let control_dir = control_socket_dir().map_err(SshExecError::NotSent)?;
    let mut args = build_openssh_args(req, &control_dir, known_hosts_path, false, false)
        .map_err(SshExecError::NotSent)?;
    args.push(command.to_string());

    let mut cmd = Command::new(&binary);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|error| SshExecError::NotSent(format!("failed to spawn system ssh: {error}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        if !stdin_bytes.is_empty() {
            stdin
                .write_all(stdin_bytes)
                .await
                .map_err(|error| SshExecError::Interrupted(error.to_string()))?;
        }
        drop(stdin);
    }

    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| SshExecError::NotSent("ssh stdout pipe unavailable".into()))?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| SshExecError::NotSent("ssh stderr pipe unavailable".into()))?;

    let read_capped = |mut pipe: tokio::process::ChildStdout, cap: usize| async move {
        let mut buf = Vec::new();
        let mut truncated = false;
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    let room = cap.saturating_sub(buf.len());
                    if n > room {
                        truncated = true;
                    }
                    buf.extend_from_slice(&chunk[..n.min(room)]);
                }
                Err(_) => break,
            }
        }
        (buf, truncated)
    };
    let read_err_capped = |mut pipe: tokio::process::ChildStderr, cap: usize| async move {
        let mut buf = Vec::new();
        let mut truncated = false;
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    let room = cap.saturating_sub(buf.len());
                    if n > room {
                        truncated = true;
                    }
                    buf.extend_from_slice(&chunk[..n.min(room)]);
                }
                Err(_) => break,
            }
        }
        (buf, truncated)
    };

    let work = async {
        let out_task = tokio::spawn(read_capped(stdout_pipe, max_output_bytes));
        let err_task = tokio::spawn(read_err_capped(stderr_pipe, max_output_bytes));
        let status = child
            .wait()
            .await
            .map_err(|error| SshExecError::Interrupted(error.to_string()))?;
        let (stdout, out_trunc) = out_task.await.unwrap_or_default();
        let (stderr, err_trunc) = err_task.await.unwrap_or_default();
        Ok(SshExecOutput {
            exit_code: status.code(),
            stdout,
            stderr,
            truncated: out_trunc || err_trunc,
        })
    };

    match tokio::time::timeout(wait, work).await {
        Ok(result) => result,
        Err(_) => {
            let _ = child.start_kill();
            Err(SshExecError::Interrupted(format!(
                "OpenSSH command timed out after {}s",
                wait.as_secs()
            )))
        }
    }
}

/// Spawn an interactive system OpenSSH terminal session inside a local PTY
/// so users get full OpenSSH capabilities (FIDO2, RSA, `@cert-authority`,
/// `Include`/`Match`, hardware prompts) inside the integrated terminal dock.
pub fn spawn_openssh_pty(
    req: &SshSpawnRequest,
    known_hosts_path: &Path,
    replay: Arc<ReplayBuffer>,
    sink: EventSink,
) -> Result<HostedSshSpawn, String> {
    let binary = locate_ssh_binary(std::env::var_os("PATH").as_deref())
        .ok_or_else(|| "system OpenSSH (`ssh`) was not found in PATH".to_string())?;
    let control_dir = control_socket_dir()?;
    let args = build_openssh_args(req, &control_dir, known_hosts_path, true, true)?;
    let forwards = Arc::new(ForwardRegistry::new_with_dynamic(
        &req.local_forwards,
        &req.remote_forwards,
        &req.dynamic_forwards,
    ));
    let spawn_req = SpawnRequest {
        shell: binary.to_string_lossy().into_owned(),
        args,
        cwd: None,
        env: std::collections::HashMap::new(),
        rows: req.rows,
        cols: req.cols,
        project_id: req.project_id.clone(),
        extension_id: None,
        enable_shell_integration: false,
        force_utf8: true,
        origin: crate::session::SessionOrigin::Local,
        skip_user_profile: true,
        sandboxed: false,
        sandbox_network: None,
    };
    let session = crate::session::spawn_session_with_identity(
        spawn_req,
        Path::new(""),
        &crate::session::PathInjection::default(),
        uuid::Uuid::new_v4().to_string(),
        replay,
        sink,
        crate::session::detached_desk_channel(),
    )?;
    Ok(HostedSshSpawn {
        process: SshTerminalSession::from_openssh_pty(Arc::new(session), forwards),
        host_key_status: "verified".to_string(),
        host_key_fingerprint: "system-openssh".to_string(),
        integration_enabled: false,
        integration_degraded_reason: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::{SshJumpHop, SshTransportKind};
    use crate::ssh_forward::{DynamicForward, LocalForward, RemoteForward};

    fn sample_req() -> SshSpawnRequest {
        SshSpawnRequest {
            host: "prod.example.com".into(),
            port: 2222,
            username: "deploy".into(),
            auth_method: SshAuthMethod::PrivateKey,
            credential_ref: None,
            private_key_path: Some("~/.ssh/id_rsa".into()),
            rows: 24,
            cols: 80,
            project_id: None,
            profile_id: "ssh-1".into(),
            display_name: "Prod".into(),
            jump_chain: vec![SshJumpHop {
                host: "bastion.example.com".into(),
                port: 22,
                username: "jump".into(),
                auth_method: SshAuthMethod::Agent,
                credential_ref: None,
                private_key_path: None,
            }],
            local_forwards: vec![LocalForward {
                id: "l1".into(),
                local_port: 8080,
                remote_host: "db.internal".into(),
                remote_port: 5432,
                enabled: true,
            }],
            remote_forwards: vec![RemoteForward {
                id: "r1".into(),
                remote_port: 9000,
                local_host: "localhost".into(),
                local_port: 3000,
                enabled: true,
            }],
            dynamic_forwards: vec![DynamicForward {
                id: "d1".into(),
                local_port: 1080,
                enabled: true,
            }],
            proxy_command: Some("cloudflared access ssh --hostname %h".into()),
            transport: SshTransportKind::OpenSsh,
            otp_code: None,
            host_key_trust_policy: HostKeyTrustPolicy::Strict,
            accept_host_key_fingerprint: None,
            enable_shell_integration: false,
        }
    }

    #[test]
    fn builds_strict_loopback_openssh_args_and_blocks_option_injection() {
        let req = sample_req();
        let args = build_openssh_args(
            &req,
            Path::new("/tmp/cm"),
            Path::new("/tmp/known_hosts"),
            true,
            true,
        )
        .expect("valid args");
        assert!(args.contains(&"StrictHostKeyChecking=yes".to_string()));
        assert!(args.contains(&"UserKnownHostsFile=/tmp/known_hosts".to_string()));
        assert!(args.contains(&"-J".to_string()));
        assert!(args.contains(&"jump@bastion.example.com:22".to_string()));
        assert!(args.contains(&"127.0.0.1:8080:db.internal:5432".to_string()));
        assert!(args.contains(&"127.0.0.1:9000:localhost:3000".to_string()));
        assert!(args.contains(&"127.0.0.1:1080".to_string()));
        assert!(args.contains(&"ProxyCommand=cloudflared access ssh --hostname %h".to_string()));
        assert_eq!(
            args.last().map(String::as_str),
            Some("deploy@prod.example.com")
        );

        let mut bad = req.clone();
        bad.host = "-oProxyCommand=evil".into();
        assert!(build_openssh_args(
            &bad,
            Path::new("/tmp/cm"),
            Path::new("/tmp/known_hosts"),
            false,
            false
        )
        .is_err());
    }
}

//! Map subsystem-specific snapshots to managed process rows.

use super::*;

pub(super) fn map_external_status(state: &ExternalAgentProcessState) -> ManagedStatus {
    match state {
        ExternalAgentProcessState::Starting => ManagedStatus::Starting,
        ExternalAgentProcessState::Running => ManagedStatus::Running,
        ExternalAgentProcessState::Stopping => ManagedStatus::Stopping,
        ExternalAgentProcessState::Stopped => ManagedStatus::Stopped,
        ExternalAgentProcessState::Failed => ManagedStatus::Error,
    }
}

pub(super) fn external_row(
    id: String,
    command: String,
    pid: Option<u32>,
    state: &ExternalAgentProcessState,
) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::ExternalAgent,
        id,
        name: command,
        pid,
        status: map_external_status(state),
        can_kill: true,
        // Restart = disconnect + reconnect, orchestrated in the renderer.
        can_restart: true,
        detail: None,
    }
}

pub(super) fn acp_row(info: &AcpTerminalManagedInfo) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::AcpTerminal,
        id: info.id.clone(),
        name: info.command.clone(),
        pid: info.pid,
        status: if info.running {
            ManagedStatus::Running
        } else {
            ManagedStatus::Stopped
        },
        can_kill: true,
        can_restart: false,
        detail: Some(info.session_id.clone()),
    }
}

pub(super) fn mcp_row(info: &McpManagedInfo) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::McpServer,
        id: MCP_SINGLETON_ID.to_string(),
        name: format!("127.0.0.1:{}", info.port),
        // In-process listener: no child of its own to attribute.
        pid: None,
        status: ManagedStatus::Running,
        can_kill: true,
        can_restart: false,
        detail: info.started_at.clone(),
    }
}

pub(super) fn codeserver_row(info: &CodeServerManagedInfo) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::CodeServer,
        // The canonical project root is the instance key, so it is also what
        // kill / restart route on.
        id: info.root.clone(),
        name: format!("code-server 127.0.0.1:{}", info.port),
        pid: info.pid,
        // `managed_snapshot` prunes exited children, so a listed row is alive.
        status: ManagedStatus::Running,
        can_kill: true,
        // Restart = stop + re-ensure, both available natively for this subsystem.
        can_restart: true,
        detail: Some(info.root.clone()),
    }
}

pub(super) fn plugin_host_row(info: &NodePluginManagedInfo) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::PluginHost,
        id: info.plugin_id.clone(),
        name: format!("node ({})", info.plugin_id),
        pid: info.pid,
        status: if info.launching {
            ManagedStatus::Starting
        } else {
            ManagedStatus::Running
        },
        can_kill: true,
        // Restarting means re-running the plugin's activation, which is the
        // plugin manager's job, not this registry's.
        can_restart: false,
        detail: Some(info.plugin_id.clone()),
    }
}

pub(super) fn python_plugin_host_row(info: &PythonPluginManagedInfo) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::PluginHost,
        id: format!("python:{}", info.plugin_id),
        name: format!("python ({})", info.plugin_id),
        pid: info.pid,
        status: ManagedStatus::Running,
        can_kill: true,
        can_restart: false,
        detail: Some(info.plugin_id.clone()),
    }
}

pub(super) fn vscode_sidecar_host_row(info: &VscodeSidecarManagedInfo) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::PluginHost,
        id: info.id.clone(),
        name: format!("{} ({})", info.kind, info.label),
        pid: Some(info.pid),
        status: if info.stop_unconfirmed {
            ManagedStatus::Unconfirmed
        } else {
            ManagedStatus::Running
        },
        can_kill: true,
        can_restart: false,
        detail: info.detail.clone(),
    }
}

pub(super) fn headless_row(info: &HeadlessManagedInfo) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::HeadlessTerminal,
        id: info.id.clone(),
        name: info.shell.clone(),
        pid: info.pid,
        // Same rule as the interactive PTYs: the session outlives its child,
        // so only the waiter thread's flag can be trusted.
        status: if info.alive {
            ManagedStatus::Running
        } else {
            ManagedStatus::Stopped
        },
        can_kill: true,
        can_restart: false,
        detail: None,
    }
}

/// Singleton logical id for the one-per-app cloudflared tunnel row.
const TUNNEL_SINGLETON_ID: &str = "cloudflared";

pub(super) fn tunnel_row(info: &TunnelManagedInfo) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::Tunnel,
        id: TUNNEL_SINGLETON_ID.to_string(),
        name: "cloudflared".to_string(),
        pid: info.pid,
        status: ManagedStatus::Running,
        can_kill: true,
        can_restart: false,
        detail: info.public_url.clone(),
    }
}

/// Build a row for one running background job.
///
/// `detail` carries the owner so the panel can distinguish a chat-session job
/// from one a scheduled task left running — the distinction that makes an
/// unexpected long-lived process explicable rather than alarming.
pub(super) fn background_job_row(job: &cognia_jobs::JobRecord) -> ManagedProcess {
    let detail = match &job.owner {
        cognia_jobs::JobOwner::Session { session_id } => format!("session {session_id}"),
        cognia_jobs::JobOwner::ScheduledTask { task_id } => format!("scheduled task {task_id}"),
        cognia_jobs::JobOwner::App => "detached".to_string(),
        cognia_jobs::JobOwner::PersistentProcess { .. } => "persistent process".to_string(),
    };
    // Its own process has ended, and what it started still runs.
    let detail = if job.status.is_terminal() {
        format!("{detail}, descendants only")
    } else {
        detail
    };
    ManagedProcess {
        subsystem: ManagedSubsystem::BackgroundJob,
        id: job.id.clone(),
        name: job.label.clone().unwrap_or_else(|| job.command.clone()),
        pid: job.pid,
        status: ManagedStatus::Running,
        can_kill: true,
        can_restart: false,
        detail: Some(detail),
    }
}

pub(super) fn sidecar_row(pid: Option<u32>, ready: bool) -> ManagedProcess {
    ManagedProcess {
        subsystem: ManagedSubsystem::ChatSidecar,
        id: SIDECAR_SINGLETON_ID.to_string(),
        name: "claude-host.mjs".to_string(),
        pid,
        status: if ready {
            ManagedStatus::Running
        } else {
            ManagedStatus::Starting
        },
        can_kill: true,
        can_restart: false,
        detail: None,
    }
}

/// Singleton logical id for the one-per-app local browser runtime row.
const LOCAL_BROWSER_SINGLETON_ID: &str = "local-browser";

/// Row for the local browser runtime. Listed while running, restarting after a
/// crash, or parked in `failed` (so the user can see why and restart it).
pub(super) fn local_browser_row(info: &LocalBrowserManagedInfo) -> ManagedProcess {
    let (status, detail) = match &info.phase {
        LocalBrowserManagedPhase::Running => (
            ManagedStatus::Running,
            info.generation
                .map(|generation| format!("generation {generation}")),
        ),
        LocalBrowserManagedPhase::Restarting { attempt } => (
            ManagedStatus::Starting,
            Some(format!("restart attempt {attempt}")),
        ),
        LocalBrowserManagedPhase::Failed(error) => (ManagedStatus::Error, Some(error.clone())),
    };
    ManagedProcess {
        subsystem: ManagedSubsystem::LocalBrowser,
        id: LOCAL_BROWSER_SINGLETON_ID.to_string(),
        name: match &info.address {
            Some(address) => format!("local-main.mjs {address}"),
            None => "local-main.mjs".to_string(),
        },
        pid: info.pid,
        status,
        can_kill: true,
        // Restart = stop + the same start path `browser_local_start` uses.
        can_restart: true,
        detail,
    }
}

/// Rows for the live file-share listeners (ADR-0222). The WebDAV and SFTP
/// servers run inside this process, so they carry no pid of their own; the
/// tunnel row carries the cloudflared child's. The three stop and restart
/// together, so any row's id routes to the whole listener.
pub(super) fn file_share_rows(
    status: &cognia_file_share::listener::ListenerStatus,
) -> Vec<ManagedProcess> {
    let bind = match status.config.exposure {
        cognia_file_share::listener::Exposure::Lan => "0.0.0.0",
        _ => "127.0.0.1",
    };
    let row = |id: &str, name: String, pid: Option<u32>, detail: Option<String>| ManagedProcess {
        subsystem: ManagedSubsystem::FileShare,
        id: id.to_string(),
        name,
        pid,
        status: ManagedStatus::Running,
        can_kill: true,
        can_restart: true,
        detail,
    };
    let mut rows = Vec::new();
    if let Some(port) = status.webdav_port {
        let scheme = if status.config.webdav_tls() {
            "https"
        } else {
            "http"
        };
        rows.push(row(
            "webdav",
            format!("webdav {scheme}://{bind}:{port}"),
            None,
            None,
        ));
    }
    if let Some(port) = status.sftp_port {
        // SFTP stays on loopback behind a tunnel; only `lan` binds it wide.
        rows.push(row("sftp", format!("sftp {bind}:{port}"), None, None));
    }
    if status.tunnel_pid.is_some() || status.tunnel_url.is_some() {
        rows.push(row(
            "tunnel",
            "cloudflared".to_string(),
            status.tunnel_pid,
            status.tunnel_url.clone(),
        ));
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codeserver_row_routes_on_the_project_root_and_allows_restart() {
        let row = codeserver_row(&CodeServerManagedInfo {
            root: "/work/proj".into(),
            port: 43117,
            pid: Some(4242),
        });
        assert_eq!(row.subsystem, ManagedSubsystem::CodeServer);
        // Kill / restart route on the id, which must be the instance key.
        assert_eq!(row.id, "/work/proj");
        assert!(row.name.contains("43117"));
        assert_eq!(row.pid, Some(4242));
        assert_eq!(row.status, ManagedStatus::Running);
        assert!(row.can_kill && row.can_restart);
        assert_eq!(row.detail.as_deref(), Some("/work/proj"));
    }

    #[test]
    fn file_share_rows_list_each_running_listener() {
        use cognia_file_share::listener::{Exposure, ListenerConfig, ListenerStatus};
        let mut status = ListenerStatus {
            config: ListenerConfig {
                enabled: true,
                exposure: Exposure::Loopback,
                ..ListenerConfig::default()
            },
            webdav_port: Some(27893),
            sftp_port: Some(27894),
            tunnel_url: None,
            tunnel_pid: None,
            tunnel_token_set: false,
            errors: Vec::new(),
            endpoints: Default::default(),
        };
        let rows = file_share_rows(&status);
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .all(|row| row.subsystem == ManagedSubsystem::FileShare
                && row.can_kill
                && row.can_restart
                && row.pid.is_none()));
        assert_eq!(rows[0].name, "webdav http://127.0.0.1:27893");
        assert_eq!(rows[1].name, "sftp 127.0.0.1:27894");

        status.tunnel_pid = Some(77);
        status.tunnel_url = Some("https://x.trycloudflare.com".into());
        let rows = file_share_rows(&status);
        let tunnel = rows.iter().find(|row| row.id == "tunnel").unwrap();
        assert_eq!(tunnel.pid, Some(77));
        assert_eq!(
            tunnel.detail.as_deref(),
            Some("https://x.trycloudflare.com")
        );

        status.webdav_port = None;
        status.sftp_port = None;
        status.tunnel_pid = None;
        status.tunnel_url = None;
        assert!(file_share_rows(&status).is_empty());
        assert_eq!(
            serde_json::to_string(&ManagedSubsystem::FileShare).unwrap(),
            "\"fileShare\""
        );
    }

    #[test]
    fn managed_process_round_trips_camel_case() {
        let row = sidecar_row(Some(42), true);
        let json = serde_json::to_string(&row).unwrap();
        assert!(json.contains("\"subsystem\":\"chatSidecar\""));
        assert!(json.contains("\"pid\":42"));
        assert!(json.contains("\"status\":\"running\""));
        assert!(json.contains("\"canKill\":true"));
        assert!(json.contains("\"canRestart\":false"));
    }

    #[test]
    fn map_external_status_covers_all_variants() {
        use ExternalAgentProcessState as S;
        assert_eq!(map_external_status(&S::Starting), ManagedStatus::Starting);
        assert_eq!(map_external_status(&S::Running), ManagedStatus::Running);
        assert_eq!(map_external_status(&S::Stopping), ManagedStatus::Stopping);
        assert_eq!(map_external_status(&S::Stopped), ManagedStatus::Stopped);
        assert_eq!(map_external_status(&S::Failed), ManagedStatus::Error);
    }

    #[test]
    fn external_row_is_kill_and_restart_capable() {
        let row = external_row(
            "cfg-1".into(),
            "npx".into(),
            Some(7),
            &ExternalAgentProcessState::Running,
        );
        assert_eq!(row.subsystem, ManagedSubsystem::ExternalAgent);
        assert_eq!(row.id, "cfg-1");
        assert_eq!(row.name, "npx");
        assert_eq!(row.pid, Some(7));
        assert_eq!(row.status, ManagedStatus::Running);
        assert!(row.can_kill && row.can_restart);
    }

    #[test]
    fn acp_row_is_kill_only_and_carries_session() {
        let info = AcpTerminalManagedInfo {
            id: "term_1".into(),
            session_id: "sess-9".into(),
            command: "cat".into(),
            pid: Some(9),
            running: true,
        };
        let row = acp_row(&info);
        assert_eq!(row.subsystem, ManagedSubsystem::AcpTerminal);
        assert_eq!(row.status, ManagedStatus::Running);
        assert!(row.can_kill && !row.can_restart);
        assert_eq!(row.detail.as_deref(), Some("sess-9"));

        let dead = acp_row(&AcpTerminalManagedInfo {
            running: false,
            ..info
        });
        assert_eq!(dead.status, ManagedStatus::Stopped);
    }

    #[test]
    fn plugin_host_row_is_kill_only_and_shows_launching() {
        let running = plugin_host_row(&NodePluginManagedInfo {
            plugin_id: "web-tools".into(),
            pid: Some(4242),
            launching: false,
        });
        assert_eq!(running.subsystem, ManagedSubsystem::PluginHost);
        assert_eq!(running.id, "web-tools");
        assert!(running.name.contains("web-tools"));
        assert_eq!(running.pid, Some(4242));
        assert_eq!(running.status, ManagedStatus::Running);
        assert!(running.can_kill && !running.can_restart);

        // A reserved-but-not-yet-spawned host has no pid to join on.
        let launching = plugin_host_row(&NodePluginManagedInfo {
            plugin_id: "web-tools".into(),
            pid: None,
            launching: true,
        });
        assert_eq!(launching.status, ManagedStatus::Starting);
        assert_eq!(launching.pid, None);
    }

    #[test]
    fn headless_row_tracks_child_liveness() {
        let info = HeadlessManagedInfo {
            id: "hl-1".into(),
            shell: "/bin/zsh".into(),
            pid: Some(77),
            alive: true,
        };
        let row = headless_row(&info);
        assert_eq!(row.subsystem, ManagedSubsystem::HeadlessTerminal);
        assert_eq!(row.name, "/bin/zsh");
        assert_eq!(row.status, ManagedStatus::Running);

        let dead = headless_row(&HeadlessManagedInfo {
            alive: false,
            ..info
        });
        assert_eq!(dead.status, ManagedStatus::Stopped);
    }

    #[test]
    fn tunnel_row_is_a_singleton_carrying_the_public_url() {
        let row = tunnel_row(&TunnelManagedInfo {
            pid: Some(909),
            public_url: Some("https://x.trycloudflare.com".into()),
        });
        assert_eq!(row.subsystem, ManagedSubsystem::Tunnel);
        assert_eq!(row.id, TUNNEL_SINGLETON_ID);
        assert_eq!(row.pid, Some(909));
        assert!(row.can_kill && !row.can_restart);
        assert_eq!(row.detail.as_deref(), Some("https://x.trycloudflare.com"));
    }

    fn job(owner: cognia_jobs::JobOwner) -> cognia_jobs::JobRecord {
        cognia_jobs::JobRecord {
            id: "job-1".into(),
            command: "pnpm dev".into(),
            cwd: "/repo".into(),
            owner,
            status: cognia_jobs::JobStatus::Running,
            exit_code: None,
            pid: Some(4242),
            started_at_ms: 1,
            ended_at_ms: None,
            total_output_bytes: 0,
            dropped_output_bytes: 0,
            label: None,
        }
    }

    #[test]
    fn background_job_row_is_kill_only_and_falls_back_to_the_command() {
        let row = background_job_row(&job(cognia_jobs::JobOwner::Session {
            session_id: "s1".into(),
        }));
        assert_eq!(row.subsystem, ManagedSubsystem::BackgroundJob);
        assert_eq!(row.id, "job-1");
        assert_eq!(row.name, "pnpm dev", "no label ⇒ show the command");
        assert_eq!(row.pid, Some(4242));
        assert!(row.can_kill && !row.can_restart);
    }

    #[test]
    fn background_job_row_labels_the_owner_so_a_stray_process_is_explicable() {
        // "Why is this still running?" is answered by the owner, which is the
        // one thing the old sidecar-owned shells could never tell anyone.
        let session = background_job_row(&job(cognia_jobs::JobOwner::Session {
            session_id: "s1".into(),
        }));
        assert_eq!(session.detail.as_deref(), Some("session s1"));

        let scheduled = background_job_row(&job(cognia_jobs::JobOwner::ScheduledTask {
            task_id: "nightly".into(),
        }));
        assert_eq!(scheduled.detail.as_deref(), Some("scheduled task nightly"));

        let detached = background_job_row(&job(cognia_jobs::JobOwner::App));
        assert_eq!(detached.detail.as_deref(), Some("detached"));

        let mut ended = job(cognia_jobs::JobOwner::App);
        ended.status = cognia_jobs::JobStatus::Exited;
        let leftover = background_job_row(&ended);
        assert_eq!(
            leftover.detail.as_deref(),
            Some("detached, descendants only")
        );
        assert!(leftover.can_kill);
    }

    #[test]
    fn background_job_row_prefers_an_explicit_label_over_the_raw_command() {
        let mut rec = job(cognia_jobs::JobOwner::App);
        rec.label = Some("dev server".into());
        assert_eq!(background_job_row(&rec).name, "dev server");
    }

    #[test]
    fn local_browser_row_is_a_restartable_singleton_on_its_loopback_port() {
        let row = local_browser_row(&LocalBrowserManagedInfo {
            pid: Some(5150),
            address: Some("127.0.0.1:51234".into()),
            generation: Some(2),
            phase: LocalBrowserManagedPhase::Running,
        });
        assert_eq!(row.subsystem, ManagedSubsystem::LocalBrowser);
        assert_eq!(row.id, LOCAL_BROWSER_SINGLETON_ID);
        assert!(row.name.contains("127.0.0.1:51234"));
        assert_eq!(row.pid, Some(5150));
        assert_eq!(row.status, ManagedStatus::Running);
        assert!(row.can_kill && row.can_restart);
        assert_eq!(row.detail.as_deref(), Some("generation 2"));
    }

    #[test]
    fn local_browser_row_maps_restarting_and_failed_phases() {
        let restarting = local_browser_row(&LocalBrowserManagedInfo {
            pid: None,
            address: None,
            generation: None,
            phase: LocalBrowserManagedPhase::Restarting { attempt: 3 },
        });
        assert_eq!(restarting.status, ManagedStatus::Starting);
        assert_eq!(restarting.pid, None);
        assert_eq!(restarting.name, "local-main.mjs");
        assert_eq!(restarting.detail.as_deref(), Some("restart attempt 3"));

        let failed = local_browser_row(&LocalBrowserManagedInfo {
            pid: None,
            address: None,
            generation: None,
            phase: LocalBrowserManagedPhase::Failed("exited 6 times".into()),
        });
        assert_eq!(failed.status, ManagedStatus::Error);
        assert_eq!(failed.detail.as_deref(), Some("exited 6 times"));
        assert!(failed.can_kill && failed.can_restart);
    }

    #[test]
    fn mcp_row_is_singleton_kill_only() {
        let info = McpManagedInfo {
            port: 8765,
            started_at: Some("2026-07-17T00:00:00Z".into()),
        };
        let row = mcp_row(&info);
        assert_eq!(row.id, MCP_SINGLETON_ID);
        assert!(row.name.contains("8765"));
        assert_eq!(row.pid, None);
        assert!(row.can_kill && !row.can_restart);
        assert_eq!(row.detail.as_deref(), Some("2026-07-17T00:00:00Z"));
    }

    #[test]
    fn sidecar_row_status_reflects_readiness() {
        assert_eq!(sidecar_row(None, false).status, ManagedStatus::Starting);
        assert_eq!(sidecar_row(Some(1), true).status, ManagedStatus::Running);
        assert_eq!(sidecar_row(Some(1), true).id, SIDECAR_SINGLETON_ID);
    }

    #[test]
    fn python_and_vscode_plugin_host_rows_use_namespaced_ids() {
        let py = python_plugin_host_row(&PythonPluginManagedInfo {
            plugin_id: "acme.py".into(),
            pid: Some(9001),
        });
        assert_eq!(py.subsystem, ManagedSubsystem::PluginHost);
        assert_eq!(py.id, "python:acme.py");
        assert_eq!(py.name, "python (acme.py)");
        assert_eq!(py.pid, Some(9001));
        assert!(py.can_kill && !py.can_restart);

        let host = VscodeSidecarManagedInfo {
            id: "vscode:esbenp.prettier-vscode".into(),
            kind: "vscode",
            label: "esbenp.prettier-vscode".into(),
            pid: 9002,
            detail: Some("esbenp.prettier-vscode".into()),
            stop_unconfirmed: false,
        };
        let vs = vscode_sidecar_host_row(&host);
        assert_eq!(vs.status, ManagedStatus::Running);
        assert_eq!(vs.subsystem, ManagedSubsystem::PluginHost);
        assert_eq!(vs.id, "vscode:esbenp.prettier-vscode");
        assert_eq!(vs.name, "vscode (esbenp.prettier-vscode)");
        assert_eq!(vs.pid, Some(9002));
        assert!(vs.can_kill && !vs.can_restart);

        let left = vscode_sidecar_host_row(&VscodeSidecarManagedInfo {
            stop_unconfirmed: true,
            ..host
        });
        assert_eq!(left.status, ManagedStatus::Unconfirmed);
        assert!(left.can_kill);
    }
}

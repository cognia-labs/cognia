//! Host performance sampling. Hosts supply their own build identity and the
//! port for managed process snapshots and frame delivery.

use serde::{Deserialize, Serialize};

pub mod process;
pub mod runtime;
pub mod sampler;
pub mod teardown;
pub mod trace;

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The cognia subsystem that owns a managed process. Serialized camelCase so
/// the TS union (`lib/perf/backend/types.ts`) matches on `"externalAgent"` etc.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ManagedSubsystem {
    ExternalAgent,
    ChatSidecar,
    AcpTerminal,
    McpServer,
    CodeServer,
    /// Long-lived Node plugin hosts (one per running Node-runtime plugin).
    PluginHost,
    /// Headless PTY sessions (agent/automation shells). The dock's integrated
    /// terminals are not listed: their PTYs live in the durable
    /// `cognia-server desktop-host`, which outlives the app by design.
    HeadlessTerminal,
    /// The cloudflared tunnel. Not a cognia binary, but a child we spawn and
    /// the only one that exposes a public hostname, so it belongs on the list.
    Tunnel,
    /// Background jobs — `bash(run_in_background)` and scheduled-task work,
    /// owned by `cognia-jobs`. Previously invisible here: they were spawned
    /// inside the sidecar, so they were the sidecar's grandchildren and no
    /// subsystem registry knew they existed.
    BackgroundJob,
    /// The local Chromium runtime (ADR-0201): one Node child running
    /// `local-main.mjs` on a loopback port, supervised by
    /// `cognia-local-browser`, which in turn owns the Chromium processes.
    LocalBrowser,
    /// The live file-share listeners (ADR-0222): in-process WebDAV and SFTP
    /// servers on their own ports, and the cloudflared child a tunnel
    /// exposure spawns. They expose the user's files on the network, so they
    /// are listed (and stoppable) like any other child.
    FileShare,
}

/// Lifecycle state of a managed process, normalized across subsystems.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ManagedStatus {
    Starting,
    Running,
    Stopping,
    Stopped,
    Error,
    /// It was told to stop, and nobody knows whether it has.
    Unconfirmed,
}

/// One row in the unified managed-process view. Joined to the OS process by
/// `pid` on the frontend (against `PerfSample.processes`) for live CPU/memory.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ManagedProcess {
    pub subsystem: ManagedSubsystem,
    /// Logical id within the subsystem (config id, terminal id, or a singleton
    /// sentinel for the sidecar / MCP server). Used to route control actions.
    pub id: String,
    /// Process / command identifier (e.g. `npx`, `/bin/zsh`, `claude-host.mjs`,
    /// `127.0.0.1:<port>`). Not a translatable label — the subsystem's display
    /// name is localized on the frontend from `subsystem`.
    pub name: String,
    pub pid: Option<u32>,
    pub status: ManagedStatus,
    pub can_kill: bool,
    pub can_restart: bool,
    /// Optional secondary detail (session id, project id, start time…).
    pub detail: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_process_retains_the_desktop_wire_shape() {
        let row = ManagedProcess {
            subsystem: ManagedSubsystem::LocalBrowser,
            id: "browser".into(),
            name: "Chromium".into(),
            pid: Some(42),
            status: ManagedStatus::Running,
            can_kill: true,
            can_restart: false,
            detail: None,
        };
        let wire = serde_json::json!({
            "subsystem": "localBrowser", "id": "browser", "name": "Chromium", "pid": 42,
            "status": "running", "canKill": true, "canRestart": false, "detail": null
        });
        assert_eq!(serde_json::to_value(&row).unwrap(), wire);
        assert_eq!(serde_json::from_value::<ManagedProcess>(wire).unwrap(), row);
    }
}

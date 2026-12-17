//! Unified managed-process registry.
//!
//! cognia spawns long-lived child processes from several independent
//! subsystem registries (external-agent CLIs, the chat sidecar, ACP + PTY
//! terminals, the MCP server). Each owns its own map keyed its own way, and
//! nothing knew, across subsystems, *which OS process cognia started and who
//! owns it*.
//!
//! This module is a thin **aggregator** over those registries. It does not
//! own any process — it pulls a liveness snapshot from each subsystem's
//! managed state on demand (`collect`) and dispatches lifecycle control back
//! to the owning subsystem (`control_managed_process`). The snapshot rides the
//! perf sampler (`crate::perf`) as `PerfSample.managed`, powering the
//! performance panel's "Managed Processes" tab; the same list backs the
//! standalone `list_managed_processes` command.
//!
//! Design constraints honored here:
//! - **No lock held across `.await`.** Every subsystem accessor locks, clones
//!   owned data, and releases before this module awaits anything.
//! - **Control lives where the process lives.** We call each subsystem's
//!   existing kill/stop path rather than reaching into its internals. External
//!   agents are the exception: their kill/restart is orchestrated in the
//!   renderer (`ExternalAgentManager`) so the JS connection state stays in
//!   sync, so this native command rejects them.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::browser::local::{LocalBrowserManagedInfo, LocalBrowserManagedPhase};
use crate::claude::sidecar::{kill_sidecar, SidecarState};
use crate::codeserver::process::{CodeServerManagedInfo, CodeServerState};
use crate::external_agent::commands::{AcpTerminalState, ExternalAgentState};
use crate::external_agent::process::ExternalAgentProcessState;
use crate::external_agent::terminal::AcpTerminalManagedInfo;
use crate::mcp_server::{McpManagedInfo, McpServerState};
use crate::terminal::headless::{HeadlessManagedInfo, HeadlessTerminalState};
use cognia_plugin_runtime::lifecycle::{
    node_plugin_snapshot, stop_all_node_plugins, stop_node_plugin, NodePluginManagedInfo,
};
use cognia_plugin_runtime::python::{PythonPluginManagedInfo, PythonRuntimeState};
use cognia_plugin_runtime::vscode::{VscodeExtensionState, VscodeSidecarManagedInfo};
use cognia_plugin_runtime::PluginRuntimeState;

use crate::companion_api::tunnel::TunnelManagedInfo;

/// Singleton logical id for the one-per-app MCP server row.
const MCP_SINGLETON_ID: &str = "mcp-server";
/// Singleton logical id for the one-per-app chat sidecar row.
const SIDECAR_SINGLETON_ID: &str = "chat-sidecar";

pub use cognia_observability::perf::{ManagedProcess, ManagedStatus, ManagedSubsystem};

/// A lifecycle action the performance panel can request on a managed process.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ManagedControlAction {
    Kill,
    Restart,
}

mod rows;
use rows::*;

// ---------------------------------------------------------------------------
// Aggregation + control
// ---------------------------------------------------------------------------

/// Snapshot every in-scope subsystem's live processes. Runs on the perf
/// sampler tick (which owns the `AppHandle`); each accessor is non-blocking
/// and never holds a lock across an `.await`.
pub async fn collect(app: &AppHandle) -> Vec<ManagedProcess> {
    let mut out = Vec::new();

    // External agents (Codex / Claude Code / OpenCode CLIs) running as this
    // host's own processes. An agent the sandbox router placed in a container
    // or a remote sandbox (ADR-0182, ADR-0221) has no process here to sample
    // or signal, so it is read from the local manager, not the router; its
    // placement badge is where it shows.
    if let Some(st) = app.try_state::<ExternalAgentState>() {
        let mgr = st.inner().0.clone();
        for id in mgr.list().await {
            if let Some(proc) = mgr.get(&id).await {
                // `try_lock` skips a process momentarily locked in `send`
                // rather than stalling the sampler.
                if let Ok(p) = proc.try_lock() {
                    out.push(external_row(
                        p.get_config().id.clone(),
                        p.get_config().command.clone(),
                        p.get_pid(),
                        &p.get_state(),
                    ));
                }
            }
        }
    }

    // ACP terminals (agent-run shells).
    if let Some(st) = app.try_state::<AcpTerminalState>() {
        for info in st.inner().0.managed_snapshot().await {
            out.push(acp_row(&info));
        }
    }

    // MCP server (one row for its Node sidecar).
    if let Some(st) = app.try_state::<McpServerState>() {
        if let Some(info) = st.inner().managed_snapshot() {
            out.push(mcp_row(&info));
        }
    }

    // Chat sidecar.
    if let Some(st) = app.try_state::<SidecarState>() {
        if let Some((pid, ready)) = st.inner().managed_snapshot().await {
            out.push(sidecar_row(pid, ready));
        }
    }

    // Pro IDE code-server instances (one per project root). These outlive the
    // pane that opened them, so this row is the user's only way to see and stop
    // them short of quitting the app.
    if let Some(st) = app.try_state::<CodeServerState>() {
        for info in st.inner().managed_snapshot().await {
            out.push(codeserver_row(&info));
        }
    }

    // Plugin hosts — long-lived Node, Python, and VS Code extension/LSP children.
    if let Some(st) = app.try_state::<PluginRuntimeState>() {
        for info in node_plugin_snapshot(st.inner()) {
            out.push(plugin_host_row(&info));
        }
    }
    if let Some(st) = app.try_state::<PythonRuntimeState>() {
        for info in st.inner().managed_snapshot() {
            out.push(python_plugin_host_row(&info));
        }
    }
    if let Some(st) = app.try_state::<VscodeExtensionState>() {
        for info in st.inner().managed_snapshot() {
            out.push(vscode_sidecar_host_row(&info));
        }
    }

    // Headless PTYs (agent/automation shells).
    if let Some(st) = app.try_state::<HeadlessTerminalState>() {
        for info in st.inner().managed_snapshot() {
            out.push(headless_row(&info));
        }
    }

    // The cloudflared tunnel, when one is up.
    if let Some(st) = app.try_state::<crate::companion_api::CompanionServerState>() {
        if let Some(info) = st.inner().tunnel.managed_snapshot() {
            out.push(tunnel_row(&info));
        }
    }

    // The local Chromium runtime (ADR-0201), when running or failed.
    if let Some(info) = crate::browser::local::managed_snapshot(app).await {
        out.push(local_browser_row(&info));
    }

    // The live file-share listeners (ADR-0222), when serving.
    if let Some(service) = cognia_file_share::service::get() {
        out.extend(file_share_rows(&service.listener_status().await));
    }

    // Background jobs. Read from the process-global supervisor rather than
    // Tauri state, because the same registry has to work under the headless
    // binary where there is no `AppHandle` to hang state off.
    if let Some(sup) = crate::jobs::supervisor() {
        if let Ok(jobs) = sup.list(None) {
            for job in jobs.iter().filter(|j| !j.status.is_terminal()) {
                out.push(background_job_row(job));
            }
        }
    }

    out
}

/// Kill the managed process `id` owned by `subsystem` via that subsystem's
/// own teardown path.
async fn kill_subsystem(
    app: &AppHandle,
    subsystem: ManagedSubsystem,
    id: &str,
) -> Result<(), String> {
    match subsystem {
        // The panel is a user surface, so it may kill across owners — passing
        // `None` as the requester deliberately bypasses the per-session scoping
        // that constrains an agent.
        ManagedSubsystem::BackgroundJob => {
            let sup = crate::jobs::supervisor()
                .ok_or_else(|| "background jobs are not available".to_string())?;
            sup.kill(id, None)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
        ManagedSubsystem::AcpTerminal => {
            let st = app.state::<AcpTerminalState>();
            st.inner().0.kill(id).await?;
            let _ = st.inner().0.release(id).await;
            Ok(())
        }
        ManagedSubsystem::McpServer => {
            let st = app.state::<McpServerState>();
            st.inner().stop().map_err(|e| e.to_string())
        }
        ManagedSubsystem::ChatSidecar => {
            let st = app.state::<SidecarState>();
            kill_sidecar(st.inner().clone()).await;
            Ok(())
        }
        ManagedSubsystem::CodeServer => {
            app.state::<CodeServerState>().inner().stop(id).await;
            Ok(())
        }
        ManagedSubsystem::PluginHost => {
            if let Some(plugin_id) = id.strip_prefix("python:") {
                let st = app.state::<PythonRuntimeState>();
                if st.inner().stop_plugin_host(plugin_id).await {
                    Ok(())
                } else {
                    Err(format!("python plugin host {plugin_id} not running"))
                }
            } else if id.starts_with("vscode:") || id.starts_with("vscode-lsp:") {
                let st = app.state::<VscodeExtensionState>();
                if st.inner().stop_managed_sidecar(id).await {
                    Ok(())
                } else {
                    Err(format!("vscode sidecar {id} not running"))
                }
            } else {
                let st = app.state::<PluginRuntimeState>();
                stop_node_plugin(st.inner(), id)
                    .await
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }
        }
        ManagedSubsystem::HeadlessTerminal => {
            let st = app.state::<HeadlessTerminalState>();
            if st.inner().kill(id) {
                Ok(())
            } else {
                Err(format!("headless terminal {id} not found"))
            }
        }
        ManagedSubsystem::Tunnel => {
            let st = app.state::<crate::companion_api::CompanionServerState>();
            st.inner().tunnel.stop_all();
            Ok(())
        }
        ManagedSubsystem::LocalBrowser => {
            // Same path as `browser_local_stop`: frames, tailer, process, and
            // a `session.closed` event per open session.
            crate::browser::local::shutdown(app).await;
            Ok(())
        }
        // Stops serving until the next restart (here, an unlock, or a
        // settings change); the saved listener settings are kept.
        ManagedSubsystem::FileShare => {
            let service = cognia_file_share::service::require().map_err(|e| e.to_string())?;
            service.shutdown().await;
            Ok(())
        }
        ManagedSubsystem::ExternalAgent => {
            Err("external-agent lifecycle is controlled in the renderer".to_string())
        }
    }
}

/// Restart the managed process `id`. Only code-server, the local browser
/// runtime and the file-share listener support this natively: code-server
/// instances are keyed by project root and the other two are singletons, so a
/// restart is just stop + re-start with no renderer state to keep in sync.
async fn restart_subsystem(
    app: &AppHandle,
    subsystem: ManagedSubsystem,
    id: &str,
) -> Result<(), String> {
    match subsystem {
        ManagedSubsystem::CodeServer => {
            let state = app.state::<CodeServerState>();
            state.inner().stop(id).await;
            state.inner().ensure(app, id).await.map(|_| ())
        }
        ManagedSubsystem::LocalBrowser => crate::browser::local::restart(app).await,
        // The listener restarts from its saved settings.
        ManagedSubsystem::FileShare => {
            let service = cognia_file_share::service::require().map_err(|e| e.to_string())?;
            service.restart_listener().await;
            Ok(())
        }
        _ => Err(format!(
            "restart is not supported for {subsystem:?} via the native registry"
        )),
    }
}

/// Control a managed process. `Kill` is served natively for every
/// Rust-supervised subsystem; `Restart` only for code-server, the local
/// browser runtime and the file-share listener (the panel greys it out elsewhere), and external-agent control is routed through the renderer.
#[tauri::command]
pub async fn control_managed_process(
    app: AppHandle,
    subsystem: ManagedSubsystem,
    id: String,
    action: ManagedControlAction,
) -> Result<(), String> {
    match action {
        ManagedControlAction::Kill => kill_subsystem(&app, subsystem, &id).await,
        ManagedControlAction::Restart => restart_subsystem(&app, subsystem, &id).await,
    }
}

/// List every managed process. Backs non-perf callers (and tests); the perf
/// panel reads the same data off `PerfSample.managed`.
#[tauri::command]
pub async fn list_managed_processes(app: AppHandle) -> Result<Vec<ManagedProcess>, String> {
    Ok(collect(&app).await)
}

/// Every subsystem in the registry, in teardown order.
///
/// Paired with [`subsystem_index`] so the list cannot silently fall behind the
/// enum: adding a variant breaks that function's exhaustive `match`, and the
/// `every_subsystem_is_torn_down` test then catches a missing array entry.
/// This drift is not hypothetical — code-server was added to [`collect`] but
/// not to the shutdown path, and leaked a Node server holding a port past every
/// app exit until this list existed.
pub const ALL_SUBSYSTEMS: [ManagedSubsystem; 11] = [
    ManagedSubsystem::ExternalAgent,
    ManagedSubsystem::AcpTerminal,
    ManagedSubsystem::HeadlessTerminal,
    ManagedSubsystem::ChatSidecar,
    ManagedSubsystem::McpServer,
    ManagedSubsystem::CodeServer,
    ManagedSubsystem::PluginHost,
    ManagedSubsystem::Tunnel,
    ManagedSubsystem::BackgroundJob,
    ManagedSubsystem::LocalBrowser,
    ManagedSubsystem::FileShare,
];

/// Position of `subsystem` in [`ALL_SUBSYSTEMS`]. Exhaustive by construction.
///
/// Only the parity test calls this, but it stays in non-test builds so the
/// exhaustive `match` still fails compilation the moment a variant is added.
#[allow(dead_code)]
const fn subsystem_index(subsystem: ManagedSubsystem) -> usize {
    match subsystem {
        ManagedSubsystem::ExternalAgent => 0,
        ManagedSubsystem::AcpTerminal => 1,
        ManagedSubsystem::HeadlessTerminal => 2,
        ManagedSubsystem::ChatSidecar => 3,
        ManagedSubsystem::McpServer => 4,
        ManagedSubsystem::CodeServer => 5,
        ManagedSubsystem::PluginHost => 6,
        ManagedSubsystem::Tunnel => 7,
        ManagedSubsystem::BackgroundJob => 8,
        ManagedSubsystem::LocalBrowser => 9,
        ManagedSubsystem::FileShare => 10,
    }
}

/// Stop every process owned by one subsystem. Each arm calls that subsystem's
/// own teardown path; missing state (mobile, a failed init) is a no-op.
async fn teardown_subsystem(app: &AppHandle, subsystem: ManagedSubsystem) {
    match subsystem {
        ManagedSubsystem::ExternalAgent => {
            // Revoke SIWC listeners/callbacks before reaping their children;
            // the managed AppHandle can outlive Tauri's event-loop shutdown.
            if let Some(siwc) = app.try_state::<crate::siwc::SiwcState>() {
                siwc.invalidate();
            }
            if let Some(st) = app.try_state::<ExternalAgentState>() {
                // Through the router when one is installed, so agents in
                // remote sandboxes stop too (ADR-0221).
                let _ = st.inner().exec().kill_all().await;
            }
        }
        ManagedSubsystem::AcpTerminal => {
            if let Some(st) = app.try_state::<AcpTerminalState>() {
                let _ = st.inner().0.clone().kill_all().await;
            }
        }
        ManagedSubsystem::ChatSidecar => {
            if let Some(st) = app.try_state::<SidecarState>() {
                kill_sidecar(st.inner().clone()).await;
            }
        }
        ManagedSubsystem::McpServer => {
            if let Some(st) = app.try_state::<McpServerState>() {
                let _ = st.inner().stop();
            }
        }
        ManagedSubsystem::CodeServer => {
            if let Some(st) = app.try_state::<CodeServerState>() {
                st.inner().stop_all().await;
            }
        }
        ManagedSubsystem::HeadlessTerminal => {
            if let Some(st) = app.try_state::<HeadlessTerminalState>() {
                st.inner().kill_all();
            }
        }
        ManagedSubsystem::PluginHost => {
            if let Some(st) = app.try_state::<PluginRuntimeState>() {
                stop_all_node_plugins(st.inner()).await;
            }
            if let Some(st) = app.try_state::<PythonRuntimeState>() {
                st.inner().stop_all_hosts().await;
            }
            if let Some(st) = app.try_state::<VscodeExtensionState>() {
                st.inner().stop_all_sidecars().await;
            }
        }
        ManagedSubsystem::Tunnel => {
            if let Some(st) = app.try_state::<crate::companion_api::CompanionServerState>() {
                st.inner().tunnel.stop();
            }
        }
        // App exit reaps every background job, including `detach`ed ones.
        // Detaching buys survival past the CHAT SESSION, never past the app —
        // leaving orphan daemons behind is the failure mode this subsystem
        // exists to end.
        ManagedSubsystem::BackgroundJob => {
            if let Some(sup) = crate::jobs::supervisor() {
                match sup.shutdown().await {
                    Ok(ids) if !ids.is_empty() => {
                        log::info!("jobs: killed {} background job(s) on exit", ids.len());
                    }
                    Ok(_) => {}
                    Err(e) => log::warn!("jobs: shutdown failed: {e}"),
                }
            }
        }
        // Stops the Node runtime so it closes Chromium cleanly; a no-op when
        // the state is not managed or the runtime never started.
        ManagedSubsystem::LocalBrowser => {
            crate::browser::local::shutdown(app).await;
        }
        // Ends every WebDAV/SFTP session and the file-share tunnel.
        ManagedSubsystem::FileShare => {
            if let Some(service) = cognia_file_share::service::get() {
                service.shutdown().await;
            }
        }
    }
}

/// Stop every cognia-spawned child process on app exit.
///
/// Covers the whole registry plus the long-lived children that predate it and
/// have no registry row yet (the cloudflared tunnel). `kill_on_drop` is *not* a
/// fallback here: on macOS the Tauri event loop never returns, so managed state
/// is never dropped and every one of these needs an explicit call.
pub async fn teardown(app: &AppHandle) {
    for subsystem in ALL_SUBSYSTEMS {
        log::info!("stopping managed subsystem: {subsystem:?}");
        teardown_subsystem(app, subsystem).await;
        log::info!("stopped managed subsystem: {subsystem:?}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subsystem_serializes_camel_case() {
        let s = |v: &ManagedSubsystem| serde_json::to_string(v).unwrap();
        assert_eq!(s(&ManagedSubsystem::ExternalAgent), "\"externalAgent\"");
        assert_eq!(s(&ManagedSubsystem::ChatSidecar), "\"chatSidecar\"");
        assert_eq!(s(&ManagedSubsystem::AcpTerminal), "\"acpTerminal\"");
        assert_eq!(s(&ManagedSubsystem::McpServer), "\"mcpServer\"");
        assert_eq!(s(&ManagedSubsystem::CodeServer), "\"codeServer\"");
    }

    #[test]
    fn control_action_deserializes_camel_case() {
        let kill: ManagedControlAction = serde_json::from_str("\"kill\"").unwrap();
        let restart: ManagedControlAction = serde_json::from_str("\"restart\"").unwrap();
        assert_eq!(kill, ManagedControlAction::Kill);
        assert_eq!(restart, ManagedControlAction::Restart);
    }

    #[test]
    fn new_subsystems_serialize_camel_case() {
        let s = |v: &ManagedSubsystem| serde_json::to_string(v).unwrap();
        assert_eq!(s(&ManagedSubsystem::BackgroundJob), "\"backgroundJob\"");
        assert_eq!(s(&ManagedSubsystem::PluginHost), "\"pluginHost\"");
        assert_eq!(
            s(&ManagedSubsystem::HeadlessTerminal),
            "\"headlessTerminal\""
        );
        assert_eq!(s(&ManagedSubsystem::Tunnel), "\"tunnel\"");
        assert_eq!(s(&ManagedSubsystem::LocalBrowser), "\"localBrowser\"");
    }

    #[test]
    fn every_subsystem_is_torn_down() {
        // `teardown_subsystem` is exhaustive by `match`, but the list it is
        // driven from is not. Pin the two together so a new variant cannot be
        // collected without also being shut down (the code-server leak).
        assert_eq!(ALL_SUBSYSTEMS.len(), 11);
        for (i, subsystem) in ALL_SUBSYSTEMS.iter().enumerate() {
            assert_eq!(
                subsystem_index(*subsystem),
                i,
                "{subsystem:?} is out of order or listed twice in ALL_SUBSYSTEMS"
            );
        }
    }
}

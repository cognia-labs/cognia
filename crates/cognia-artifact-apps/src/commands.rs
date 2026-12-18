//! The `artifact_app_*` Tauri commands and the `AppHandle` adapters
//! `src-tauri` calls from its run callback, setup and window events
//! (behind `tauri-host`; only `src-tauri` enables it).
//!
//! Every command first takes the real calling webview Tauri injects and
//! passes its label to [`ArtifactApps`], which refuses any caller its rule
//! does not allow (main window only, or an app window holding a live
//! lease). Blocking work (entry writes, `codesign`, receipt reads) runs on a
//! blocking worker the command awaits; nothing is detached, and no lock is
//! held across an `.await`.
//!
//! Events go only to the main window (`emit_to("main", …)`), never to app
//! windows:
//!
//! - [`LAUNCH_REQUEST_EVENT`] `LaunchRequest`: answer with
//!   `artifact_app_launch_respond`.
//! - [`HOST_REQUEST_EVENT`] `HostRequest`: answer with
//!   `artifact_app_host_respond`.
//! - [`WINDOW_READY_EVENT`] `LeaseSummary`: the publication reached runtime
//!   ready (record `readyPublicationId`).
//! - [`WINDOW_CLOSED_EVENT`] `WindowClosedEvent`: a lease ended.
//! - [`LAUNCH_FAILED_EVENT`] `LaunchFailedEvent`: a launch was turned away
//!   or expired before it opened.

use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use crate::dto::{
    CreateEntryRequest, HostRespondRequest, LaunchRespondRequest, RemoveEntryRequest,
};
use crate::error::{ArtifactAppError, Result};
use crate::host::{
    ArtifactApps, CaptureReport, CloseOutcome, EntryReport, EntryStatusReport, HostInfo,
    LaunchOutcome, LaunchRequest, PurgeOutcome, ReadyReport, RemoveOutcome, RespondOutcome,
    ShellBootstrap, StorageStep,
};
use crate::ids::{AccountSession, InstallId, MAIN_WINDOW_LABEL};
use crate::leases::{LeaseSummary, ReadyStage};
use crate::queue::LaunchSource;
use crate::storage::StorageResponse;

pub const LAUNCH_REQUEST_EVENT: &str = "artifact-app://launch-request";
pub const HOST_REQUEST_EVENT: &str = "artifact-app://host-request";
pub const WINDOW_READY_EVENT: &str = "artifact-app://window-ready";
pub const WINDOW_CLOSED_EVENT: &str = "artifact-app://window-closed";
pub const LAUNCH_FAILED_EVENT: &str = "artifact-app://launch-failed";

/// Builds the hidden app window for a granted lease (`src-tauri`'s
/// `artifact_app_window`: fixed `/artifact-app` route, `incognito(true)`
/// per decision D4, its own capability). The window stays hidden until the
/// shell's `shell_ready` shows it.
pub type OpenAppWindow =
    Arc<dyn Fn(&AppHandle, &LeaseSummary) -> std::result::Result<(), String> + Send + Sync>;

/// The managed state. Create it before the app is built
/// (`Builder::manage`), so the run callback can capture URLs before `Ready`.
pub struct ArtifactAppsState {
    apps: Arc<ArtifactApps>,
    open_window: OpenAppWindow,
}

impl ArtifactAppsState {
    pub fn new(apps: Arc<ArtifactApps>, open_window: OpenAppWindow) -> Self {
        Self { apps, open_window }
    }

    pub fn apps(&self) -> &Arc<ArtifactApps> {
        &self.apps
    }
}

/// Why a lease ended, in [`WindowClosedEvent`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CloseReason {
    /// The person closed the window.
    Destroyed,
    /// The main window asked (`artifact_app_window_close`).
    Closed,
    /// The install is being uninstalled.
    Removed,
    /// The account locked, switched or unlocked again.
    Session,
    /// The shell never rendered within the handshake deadline.
    Stalled,
    /// The account's entries were purged.
    Purged,
    /// The host is exiting.
    Shutdown,
    /// The window could not be built.
    Failed,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowClosedEvent {
    pub window: LeaseSummary,
    pub reason: CloseReason,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchFailedEvent {
    pub install_id: InstallId,
    pub code: &'static str,
}

/// `artifact_app_host_respond`'s answer.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRespondOutcome {
    /// `false` when the shell's wait had run out and the answer was stored
    /// for a retry.
    pub delivered: bool,
}

fn code(error: ArtifactAppError) -> String {
    log::debug!("artifact apps: {error}");
    error.code().to_owned()
}

async fn blocking<T, F>(task: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| ArtifactAppError::Internal(format!("blocking worker: {error}")))?
}

fn emit_main<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    if let Err(error) = app.emit_to(MAIN_WINDOW_LABEL, event, payload) {
        log::warn!("artifact apps: could not emit {event}: {error}");
    }
}

fn focus_window(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn destroy_windows(app: &AppHandle, ended: &[LeaseSummary], reason: CloseReason) {
    for window in ended {
        if let Some(webview) = app.get_webview_window(window.label.as_str()) {
            if let Err(error) = webview.destroy() {
                log::warn!("artifact apps: could not close {}: {error}", window.label);
            }
        }
        emit_main(
            app,
            WINDOW_CLOSED_EVENT,
            WindowClosedEvent {
                window: window.clone(),
                reason,
            },
        );
    }
}

fn emit_launch_requests(app: &AppHandle, requests: &[LaunchRequest]) {
    for request in requests {
        emit_main(app, LAUNCH_REQUEST_EVENT, request.clone());
    }
}

// ----- adapters src-tauri calls ---------------------------------------------

/// Capture launch URLs: call from the run callback on
/// `RunEvent::Opened` (also before `Ready`) with `LaunchSource::Opened`, and
/// once in setup with `deep_link().get_current()` and
/// `LaunchSource::CurrentUrl`, before [`ArtifactApps::mark_host_ready`].
/// Running installs are focused, new questions go to the main window, and
/// refusals are reported to it. Free of blocking I/O.
pub fn capture_launch_urls<I, S>(
    app: &AppHandle,
    apps: &ArtifactApps,
    urls: I,
    source: LaunchSource,
) -> CaptureReport
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let report = apps.capture_urls(urls, source, Instant::now());
    for label in &report.focus {
        focus_window(app, label.as_str());
    }
    emit_launch_requests(app, &report.dispatch);
    for refusal in &report.refused {
        emit_main(
            app,
            LAUNCH_FAILED_EVENT,
            LaunchFailedEvent {
                install_id: refusal.install_id.clone(),
                code: refusal.code,
            },
        );
    }
    report
}

/// The account session changed (unlock, lock, switch): close the windows
/// whose lease ended and ask about queued launches.
pub fn apply_account_session(
    app: &AppHandle,
    apps: &ArtifactApps,
    session: Option<AccountSession>,
) {
    let change = apps.set_account_session(session, Instant::now());
    destroy_windows(app, &change.ended, CloseReason::Session);
    emit_launch_requests(app, &change.dispatch);
}

/// `WindowEvent::Destroyed` for an `artifact-app-*` window. Returns `true`
/// when the host should quit (ADR-0261 §5: started from an entry, main
/// window never shown, last app window closed).
pub fn handle_window_destroyed(app: &AppHandle, apps: &ArtifactApps, label: &str) -> bool {
    let Some(closed) = apps.window_destroyed(label) else {
        return false;
    };
    emit_main(
        app,
        WINDOW_CLOSED_EVENT,
        WindowClosedEvent {
            window: closed.window,
            reason: CloseReason::Destroyed,
        },
    );
    closed.quit_host
}

/// Expire stale launches and close windows whose shell never rendered. Call
/// periodically (every second or two) while anything is queued or opening.
pub fn sweep(app: &AppHandle, apps: &ArtifactApps) {
    let report = apps.sweep(Instant::now());
    destroy_windows(app, &report.stalled, CloseReason::Stalled);
    for window in &report.stalled {
        emit_main(
            app,
            LAUNCH_FAILED_EVENT,
            LaunchFailedEvent {
                install_id: window.install_id.clone(),
                code: "artifact_app_launch_stalled",
            },
        );
    }
    for install_id in report.expired_launches {
        emit_main(
            app,
            LAUNCH_FAILED_EVENT,
            LaunchFailedEvent {
                install_id,
                code: "artifact_app_launch_expired",
            },
        );
    }
}

/// The host is exiting ("Quit Cognia" from the tray or menu).
pub fn shutdown(app: &AppHandle, apps: &ArtifactApps) {
    let ended = apps.shutdown();
    destroy_windows(app, &ended, CloseReason::Shutdown);
}

// ----- main window commands ---------------------------------------------------

#[tauri::command]
pub async fn artifact_app_entry_create(
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    request: CreateEntryRequest,
) -> std::result::Result<EntryReport, String> {
    let caller = webview.label().to_owned();
    let apps = state.apps.clone();
    blocking(move || {
        let entry = request.into_entry()?;
        apps.entry_create(&caller, &entry)
    })
    .await
    .map_err(code)
}

#[tauri::command]
pub async fn artifact_app_entry_remove(
    app: AppHandle,
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    request: RemoveEntryRequest,
) -> std::result::Result<RemoveOutcome, String> {
    let caller = webview.label().to_owned();
    let apps = state.apps.clone();
    let outcome = blocking(move || {
        let (install, account, generation) = request.parse()?;
        apps.entry_remove(&caller, &install, &account, generation)
    })
    .await
    .map_err(code)?;
    if let Some(window) = &outcome.closed {
        destroy_windows(&app, std::slice::from_ref(window), CloseReason::Removed);
    }
    Ok(outcome)
}

#[tauri::command]
pub async fn artifact_app_entry_status(
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    install_id: String,
) -> std::result::Result<EntryStatusReport, String> {
    let caller = webview.label().to_owned();
    let apps = state.apps.clone();
    blocking(move || apps.entry_status(&caller, &InstallId::parse(&install_id)?))
        .await
        .map_err(code)
}

#[tauri::command]
pub fn artifact_app_window_close(
    app: AppHandle,
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    install_id: String,
) -> std::result::Result<CloseOutcome, String> {
    let install = InstallId::parse(&install_id).map_err(code)?;
    let outcome = state
        .apps
        .window_close(webview.label(), &install)
        .map_err(code)?;
    if let Some(window) = &outcome.closed {
        destroy_windows(&app, std::slice::from_ref(window), CloseReason::Closed);
    }
    Ok(outcome)
}

#[tauri::command]
pub fn artifact_app_launch(
    app: AppHandle,
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    install_id: String,
) -> std::result::Result<LaunchOutcome, String> {
    let install = InstallId::parse(&install_id).map_err(code)?;
    let result = state
        .apps
        .launch(webview.label(), install, Instant::now())
        .map_err(code)?;
    if let LaunchOutcome::Focused { window } = &result.outcome {
        focus_window(&app, window.label.as_str());
    }
    emit_launch_requests(&app, &result.dispatch);
    Ok(result.outcome)
}

#[tauri::command]
pub async fn artifact_app_launch_respond(
    app: AppHandle,
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    request: LaunchRespondRequest,
) -> std::result::Result<RespondOutcome, String> {
    let caller = webview.label().to_owned();
    let apps = state.apps.clone();
    let outcome = blocking(move || {
        let (launch, decision) = request.parse()?;
        apps.launch_respond(&caller, &launch, decision, Instant::now())
    })
    .await
    .map_err(code)?;
    match &outcome {
        RespondOutcome::Opening { window } => {
            if let Err(error) = (state.open_window)(&app, window) {
                // No window, no lease: end it so the slot and the install free up.
                if let Some(closed) = state.apps.window_destroyed(window.label.as_str()) {
                    destroy_windows(&app, &[closed.window], CloseReason::Failed);
                }
                return Err(code(ArtifactAppError::WindowFailed(error)));
            }
        }
        RespondOutcome::Focused { window } => focus_window(&app, window.label.as_str()),
        RespondOutcome::Ended { .. } => {}
    }
    Ok(outcome)
}

#[tauri::command]
pub fn artifact_app_host_respond(
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    request: HostRespondRequest,
) -> std::result::Result<HostRespondOutcome, String> {
    let (host_request, response) = request.parse().map_err(code)?;
    let completion = state
        .apps
        .host_respond(webview.label(), &host_request, response)
        .map_err(code)?;
    Ok(HostRespondOutcome {
        delivered: completion == crate::bridge::Completion::Delivered,
    })
}

#[tauri::command]
pub async fn artifact_app_entries_purge_account(
    app: AppHandle,
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    account_id: String,
) -> std::result::Result<PurgeOutcome, String> {
    let caller = webview.label().to_owned();
    let apps = state.apps.clone();
    let outcome = blocking(move || {
        let account = cognia_desktop_entries::AccountId::parse(&account_id)?;
        apps.entries_purge_account(&caller, &account)
    })
    .await
    .map_err(code)?;
    destroy_windows(&app, &outcome.closed, CloseReason::Purged);
    Ok(outcome)
}

#[tauri::command]
pub fn artifact_app_host_info(
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
) -> std::result::Result<HostInfo, String> {
    state
        .apps
        .host_info(webview.label(), Instant::now())
        .map_err(code)
}

// ----- app window (shell) commands ----------------------------------------------

#[tauri::command]
pub fn artifact_app_shell_bootstrap(
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
) -> std::result::Result<ShellBootstrap, String> {
    state.apps.shell_bootstrap(webview.label()).map_err(code)
}

#[tauri::command]
pub async fn artifact_app_shell_storage(
    app: AppHandle,
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    request: Value,
) -> std::result::Result<StorageResponse, String> {
    let caller = webview.label().to_owned();
    let step = state
        .apps
        .shell_storage(&caller, &request, Instant::now())
        .map_err(code)?;
    let waiter = match step {
        StorageStep::Answered(response) => return Ok(response),
        StorageStep::Wait(waiter) => waiter,
        StorageStep::Dispatch {
            host_request,
            waiter,
        } => {
            emit_main(&app, HOST_REQUEST_EVENT, host_request);
            waiter
        }
    };
    let outcome = waiter.wait().await;
    if let crate::bridge::WaitOutcome::TimedOut {
        request_id,
        host_request_id,
    } = &outcome
    {
        state
            .apps
            .shell_storage_expired(&caller, request_id, host_request_id);
    }
    Ok(outcome.response())
}

#[tauri::command]
pub fn artifact_app_shell_ready(
    app: AppHandle,
    webview: Webview,
    state: State<'_, ArtifactAppsState>,
    stage: ReadyStage,
) -> std::result::Result<ReadyReport, String> {
    let report = state
        .apps
        .shell_ready(webview.label(), stage)
        .map_err(code)?;
    if report.transition.show {
        focus_window(&app, report.window.label.as_str());
    }
    if report.transition.runtime_ready {
        emit_main(&app, WINDOW_READY_EVENT, report.window.clone());
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn events_are_namespaced_and_distinct() {
        let events = [
            LAUNCH_REQUEST_EVENT,
            HOST_REQUEST_EVENT,
            WINDOW_READY_EVENT,
            WINDOW_CLOSED_EVENT,
            LAUNCH_FAILED_EVENT,
        ];
        let unique: std::collections::HashSet<_> = events.iter().collect();
        assert_eq!(unique.len(), events.len());
        assert!(events
            .iter()
            .all(|event| event.starts_with("artifact-app://")));
    }

    #[test]
    fn event_payloads_serialize_as_objects() {
        let window = LeaseSummary {
            label: crate::ids::AppWindowLabel::generate(),
            install_id: InstallId::parse("0f8b3c2a-1d4e-4f6a-9b7c-2e5d8a1f3c4b").unwrap(),
            publication_id: crate::ids::PublicationId::parse("pub").unwrap(),
            stage: crate::leases::LeaseStage::Shown,
            generation: 7,
        };
        let closed = serde_json::to_value(WindowClosedEvent {
            window: window.clone(),
            reason: CloseReason::Stalled,
        })
        .unwrap();
        assert_eq!(closed["reason"], "stalled");
        assert_eq!(closed["window"]["stage"], "shown");
        assert_eq!(closed["window"]["installId"], window.install_id.as_str());
        let failed = serde_json::to_value(LaunchFailedEvent {
            install_id: window.install_id.clone(),
            code: "artifact_app_launch_expired",
        })
        .unwrap();
        assert_eq!(
            failed,
            json!({ "installId": window.install_id.as_str(), "code": "artifact_app_launch_expired" })
        );
        assert_eq!(
            serde_json::to_value(HostRespondOutcome { delivered: true }).unwrap(),
            json!({ "delivered": true })
        );
    }

    /// Tauri reads each argument from the camelCase form of its parameter
    /// name, so a parameter name is an IPC key.
    fn ipc_parameter_keys(command: &str) -> Vec<String> {
        let source = include_str!("commands.rs");
        let start = source
            .find(&format!("pub async fn {command}("))
            .expect("command is declared");
        let end = start + source[start..].find(") ->").expect("signature ends");
        source[start..end]
            .lines()
            .skip(1)
            .filter_map(|line| line.trim().split_once(": "))
            .map(|(name, _)| {
                let mut words = name.split('_');
                let first = words.next().unwrap_or_default().to_owned();
                words.fold(first, |mut key, word| {
                    let mut chars = word.chars();
                    if let Some(head) = chars.next() {
                        key.extend(head.to_uppercase());
                        key.push_str(chars.as_str());
                    }
                    key
                })
            })
            .collect()
    }

    #[test]
    fn purge_reads_the_profile_from_the_account_id_ipc_key() {
        // The main window sends the local profile as `accountId`, the key the
        // entry create and remove requests carry it under too.
        assert_eq!(
            ipc_parameter_keys("artifact_app_entries_purge_account"),
            ["app", "webview", "state", "accountId"]
        );
    }

    #[test]
    fn command_errors_are_bare_codes() {
        assert_eq!(
            code(ArtifactAppError::ForbiddenCaller),
            "artifact_app_forbidden_caller"
        );
        assert_eq!(
            code(ArtifactAppError::WindowFailed("no".into())),
            "artifact_app_window_failed"
        );
    }
}

//! Native overlay lifetimes. A scheduled job holds an app handle and a hide
//! generation, never the WebView it is meant to release.
use super::macos_panel::{self as panel, PetPanelRole as Role, ReclaimClaim};
use super::{wait_for_window_removed, LIFECYCLE_WAIT_STEPS};
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};

const RETRY: Duration = Duration::from_millis(10);
// AppKit conversion may take up to 5s. Allow both a slow build and the
// native removal to complete before abandoning a queued user request.
const QUEUE_STEPS: u32 = 5 * LIFECYCLE_WAIT_STEPS;

/// Tray callbacks run on the native event loop. Never block it waiting for
/// the same event loop to remove an old label.
pub(crate) fn open_or_queue<R: Runtime>(
    app: &AppHandle<R>,
    role: Role,
    open: impl FnOnce(&AppHandle<R>, u64) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    let generation = panel::begin_panel_open(role);
    if let Some(_guard) = panel::try_begin_panel_build(role) {
        return open(app, generation);
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        run_queued_open(role, generation, || open(&app, generation)).await;
    });
    Ok(())
}

async fn run_queued_open(role: Role, generation: u64, open: impl FnOnce() -> Result<(), String>) {
    for _ in 0..QUEUE_STEPS {
        if !panel::panel_open_requested(role, generation) {
            return;
        }
        if let Some(_guard) = panel::try_begin_panel_build(role) {
            if let Err(error) = open() {
                log::error!("{role:?}: queued open failed: {error}");
            }
            return;
        }
        tokio::time::sleep(RETRY).await;
    }
    log::error!("{role:?}: timed out waiting for the window lifecycle to become idle");
}

/// Explicit stop. The caller serializes preferences/start requests until
/// this returns. A picker can still be visible when the user turns it off.
pub(crate) async fn destroy_overlay_panel<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    role: Role,
) -> Result<(), String> {
    panel::cancel_panel_reveal(role);
    reclaim(app, label, role, None).await
}

/// An ordinary hide may be superseded at any time, including before this
/// future starts. Only reclaim the very same, still-hidden lifecycle.
pub(crate) async fn reclaim_hidden_panel<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    role: Role,
    hidden: u64,
) -> Result<(), String> {
    reclaim(app, label, role, Some(hidden)).await
}

async fn reclaim<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    role: Role,
    hidden: Option<u64>,
) -> Result<(), String> {
    for _ in 0..QUEUE_STEPS {
        match panel::claim_panel_reclaim(role, hidden) {
            ReclaimClaim::Superseded => return Ok(()),
            ReclaimClaim::Busy => tokio::time::sleep(RETRY).await,
            ReclaimClaim::Claimed => {
                let queued = (|| {
                    let Some(window) = app.get_webview_window(label) else {
                        return Ok(false);
                    };
                    if hidden.is_some() && window.is_visible().map_err(|e| e.to_string())? {
                        return Ok(false);
                    }
                    panel::detach_pet_panel(&window)?;
                    window.destroy().map_err(|e| e.to_string())?;
                    Ok(true)
                })();
                // If no destroy was queued the label is safe to use again.
                if !matches!(queued, Ok(true)) {
                    panel::finish_panel_destroy(role);
                    return queued.map(|_| ());
                }
                let result = wait_for_window_removed(app, label, role).await;
                if result.is_ok() {
                    panel::finish_panel_destroy(role);
                } else {
                    recover_late_removal(app, label, role);
                }
                return result;
            }
        }
    }
    Err(format!("timed out waiting to reclaim window '{label}'"))
}

/// Once a native close has been queued the label cannot be reused until
/// removal is confirmed. After timeout, stop polling and let the retiring
/// window signal completion. Cover removal during listener registration too.
fn recover_late_removal<R: Runtime>(app: &AppHandle<R>, label: &str, role: Role) {
    let Some(window) = app.get_webview_window(label) else {
        panel::finish_panel_destroy(role);
        return;
    };
    let once = std::sync::Arc::new(std::sync::Once::new());
    let event_once = once.clone();
    let handle = app.clone();
    let retiring_label = label.to_owned();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            event_once.call_once(|| {
                let app = handle.clone();
                let label = retiring_label.clone();
                tauri::async_runtime::spawn(async move {
                    if wait_for_window_removed(&app, &label, role).await.is_ok() {
                        panel::finish_panel_destroy(role);
                    }
                });
            });
        }
    });
    if app.get_webview_window(label).is_none() {
        once.call_once(|| {
            panel::finish_panel_destroy(role);
        });
    }
}

pub(crate) fn schedule_panel_reclaim<R: Runtime>(
    app: &AppHandle<R>,
    label: &'static str,
    role: Role,
    hidden: u64,
    grace: Duration,
) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(grace).await;
        if let Err(error) = reclaim_hidden_panel(&app, label, role, hidden).await {
            log::warn!("{label}: failed to release idle window: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reopen_queued_during_removal_runs_once_after_the_gate_clears() {
        let _serial = panel::lock_panel_state_for_test();
        let role = Role::TrayPanel;
        panel::begin_panel_destroy(role);
        let next = panel::begin_panel_open(role);
        let mut opened = false;
        tauri::async_runtime::block_on(async {
            tokio::join!(
                run_queued_open(role, next, || {
                    assert!(panel::panel_generation_is_current(role, next));
                    assert!(panel::try_begin_panel_build(role).is_none());
                    opened = true;
                    Ok(())
                }),
                async {
                    tokio::time::sleep(RETRY).await;
                    assert!(panel::finish_panel_destroy(role));
                }
            );
        });
        assert!(opened);
        panel::cancel_panel_reveal(role);
    }

    #[test]
    fn a_second_hide_cancels_even_a_queued_reopen() {
        let _serial = panel::lock_panel_state_for_test();
        let role = Role::ChatCopilot;
        let next = panel::begin_panel_open(role);
        panel::cancel_panel_reveal(role);
        tauri::async_runtime::block_on(run_queued_open(role, next, || panic!("stale open")));
    }
}

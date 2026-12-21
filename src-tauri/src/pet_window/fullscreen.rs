//! The figure over full-screen apps (ADR-0273 §4, plan WP5).
//!
//! `desktopPet.showOverFullscreen` is off by default: the figure stays out of
//! the way of a full-screen app.
//!
//!   * macOS: the sprite's collection behavior drops `FullScreenAuxiliary`
//!     (`macos_panel::sprite_collection_behavior_bits`), so AppKit keeps the
//!     panel off a full-screen app's Space. Nothing polls.
//!   * Windows: while the figure is open, `SHQueryUserNotificationState` is read
//!     every 2 s. A full-screen app, presentation mode, a Direct3D exclusive app
//!     or a full-screen Store app hides the figure, and it comes back when that
//!     ends. These hides are not the person's: no `pet://state-changed`, only the
//!     renderer's suspend and resume.
//!   * Linux: not detected. The setting is labeled unavailable there
//!     (`PetDesktopOverlaySettings.showOverFullscreen`, Settings → Pet → Windows,
//!     and their tests).

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Runtime};

use super::macos_panel;

/// Set while the figure is hidden because a full-screen app is running.
static HIDDEN_FOR_FULLSCREEN: AtomicBool = AtomicBool::new(false);

/// What the watcher does on one reading. Only Windows watches.
#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FullscreenStep {
    Hide,
    Show,
    Stay,
}

/// One reading: is a full-screen app running, did the watcher hide the figure,
/// may the figure show over full screen, is the figure meant to be open.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn fullscreen_step(
    fullscreen: bool,
    hidden_by_watcher: bool,
    show_over_fullscreen: bool,
    figure_open: bool,
) -> FullscreenStep {
    if !figure_open {
        return FullscreenStep::Stay;
    }
    let should_hide = fullscreen && !show_over_fullscreen;
    match (should_hide, hidden_by_watcher) {
        (true, false) => FullscreenStep::Hide,
        (false, true) => FullscreenStep::Show,
        _ => FullscreenStep::Stay,
    }
}

/// Forget a watcher hide (the person closed the figure, or it was destroyed).
pub(crate) fn reset() {
    HIDDEN_FOR_FULLSCREEN.store(false, Ordering::SeqCst);
}

/// Whether the figure is currently hidden for a full-screen app.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn hidden_for_fullscreen() -> bool {
    HIDDEN_FOR_FULLSCREEN.load(Ordering::SeqCst)
}

#[cfg(target_os = "windows")]
fn fullscreen_app_running() -> bool {
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_APP, QUNS_BUSY, QUNS_PRESENTATION_MODE,
        QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    // SAFETY: a read-only shell query with no arguments.
    match unsafe { SHQueryUserNotificationState() } {
        Ok(state) => {
            state == QUNS_BUSY
                || state == QUNS_RUNNING_D3D_FULL_SCREEN
                || state == QUNS_PRESENTATION_MODE
                || state == QUNS_APP
        }
        Err(_) => false,
    }
}

/// Start the Windows watcher once; a no-op on other platforms.
pub(crate) fn ensure_watcher<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "windows")]
    {
        use std::sync::OnceLock;
        use tauri::{Emitter, Manager};

        static STARTED: OnceLock<()> = OnceLock::new();
        if STARTED.set(()).is_err() {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                let role = macos_panel::PetPanelRole::Sprite;
                let figure_open = app.get_webview_window("pet").is_some()
                    && macos_panel::panel_open_intent_is_set(role)
                    && !macos_panel::panel_is_destroying(role);
                if !figure_open {
                    reset();
                    continue;
                }
                let step = fullscreen_step(
                    fullscreen_app_running(),
                    hidden_for_fullscreen(),
                    macos_panel::sprite_over_fullscreen_state(),
                    figure_open,
                );
                let Some(window) = app.get_webview_window("pet") else {
                    continue;
                };
                match step {
                    FullscreenStep::Hide => {
                        if window.hide().is_ok() {
                            HIDDEN_FOR_FULLSCREEN.store(true, Ordering::SeqCst);
                            let _ = app.emit("pet://suspend", serde_json::Value::Null);
                        }
                    }
                    FullscreenStep::Show => {
                        let generation = macos_panel::current_panel_generation(role);
                        if macos_panel::reveal_pet_panel(&window, role, false, generation).is_ok() {
                            HIDDEN_FOR_FULLSCREEN.store(false, Ordering::SeqCst);
                            let _ = app.emit("pet://resume", serde_json::Value::Null);
                            super::card::follow_figure(&app);
                        }
                    }
                    FullscreenStep::Stay => {}
                }
            }
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        let _ = macos_panel::sprite_over_fullscreen_state;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_over_a_full_screen_app_and_comes_back_after() {
        assert_eq!(fullscreen_step(true, false, false, true), FullscreenStep::Hide);
        assert_eq!(fullscreen_step(true, true, false, true), FullscreenStep::Stay);
        assert_eq!(fullscreen_step(false, true, false, true), FullscreenStep::Show);
        assert_eq!(fullscreen_step(false, false, false, true), FullscreenStep::Stay);
    }

    #[test]
    fn stays_when_the_person_lets_it_show_over_full_screen() {
        assert_eq!(fullscreen_step(true, false, true, true), FullscreenStep::Stay);
        // Allowing it while hidden brings it back.
        assert_eq!(fullscreen_step(true, true, true, true), FullscreenStep::Show);
    }

    #[test]
    fn putting_the_figure_away_forgets_a_full_screen_hide() {
        HIDDEN_FOR_FULLSCREEN.store(true, Ordering::SeqCst);
        assert!(hidden_for_fullscreen());
        reset();
        assert!(!hidden_for_fullscreen());
    }

    #[test]
    fn leaves_a_closed_figure_alone() {
        for (fullscreen, hidden, allowed) in [(true, false, false), (false, true, false)] {
            assert_eq!(
                fullscreen_step(fullscreen, hidden, allowed, false),
                FullscreenStep::Stay
            );
        }
    }
}

//! Overlay placement, display scaling, idle dismissal and window lifecycle.

use super::*;

pub(super) fn delayed_hide_is_current(
    inner: &SelectionToolbarInner,
    generation: u64,
    current: Option<&ExternalSelectionCandidate>,
) -> bool {
    inner.generation.load(Ordering::SeqCst) == generation && current.is_none()
}

/// Put a candidate on offer. The window stays hidden until the renderer has
/// measured itself and asks for it.
///
/// An error from the window itself is kept for the status page: the user only
/// sees that nothing appears.
pub(super) fn show_candidate<R: Runtime>(
    app: &AppHandle<R>,
    capture: &Capture,
    candidate: ExternalSelectionCandidate,
    selection_release: Option<(i32, i32)>,
    shortcut: Option<String>,
) -> Result<(), String> {
    let result = offer_candidate(app, capture, candidate, selection_release, shortcut);
    if let Err(error) = &result {
        // A replaced capture or a region pick is not a failure of the window.
        if capture.is_current() && require_no_region_pick(&capture.inner).is_ok() {
            *capture.inner.last_failure.lock() = Some(SelectionFailure::Reveal {
                reason: error.clone(),
                at: now_ms(),
            });
        }
    }
    result
}

fn offer_candidate<R: Runtime>(
    app: &AppHandle<R>,
    capture: &Capture,
    mut candidate: ExternalSelectionCandidate,
    selection_release: Option<(i32, i32)>,
    shortcut: Option<String>,
) -> Result<(), String> {
    let inner = &capture.inner;
    // Mouse selections follow the gesture's frozen release point, including
    // reverse drags. Keep the original AX bounds on the candidate for safe
    // replacement; keyboard selections still use those bounds for placement.
    let anchor = selection_placement_anchor(
        candidate.anchor_rect,
        selection_release,
        *inner.last_pointer.lock(),
        &desktop_monitors(app),
    );
    require_no_region_pick(inner)?;
    // A late capture must not rebuild the toolbar after stop. Keep the
    // existing recovery for a window the OS closed while still enabled.
    let _build = crate::pet_window::try_begin_overlay_panel_build(
        crate::pet_window::OverlayPanelRole::SelectionToolbar,
    )
    .ok_or_else(|| "selection toolbar is busy".to_string())?;
    if !capture.is_current() {
        return Err("selection capture was superseded".into());
    }
    let window = ensure_window(app)?;
    // Serialize synchronous native mutations with renderer commands and
    // dismissals. No parking_lot guard is held across an await.
    let mut current = inner.candidate.lock();
    if !capture.is_current() {
        return Err("selection capture was superseded".into());
    }
    *inner.pending_shortcut.lock() = shortcut;
    inner.generation.fetch_add(1, Ordering::SeqCst);
    window.hide().map_err(|error| error.to_string())?;
    inner.on_screen.store(false, Ordering::SeqCst);
    // A previous dropdown may have been dismissed while it still had
    // keyboard focus. Reset the hidden window before reusing it.
    #[cfg(target_os = "windows")]
    crate::window_utils::apply_windows_no_activate(&window)?;
    // Claim a reveal lifecycle. Everything queued for an older candidate is
    // invalidated by the bumped generation, so a `reveal` still in flight when
    // this candidate arrives cannot show the previous one's geometry.
    #[cfg(target_os = "macos")]
    crate::pet_window::begin_overlay_panel_open(
        crate::pet_window::OverlayPanelRole::SelectionToolbar,
    );
    // Placeholder placement only. The window is still hidden: the renderer
    // measures the capsule, calls `selection_toolbar_resize` (which re-anchors
    // against the real size) and only then reveals.
    let (x, y, _) = toolbar_position(app, anchor, MIN_TOOLBAR_WIDTH, MIN_TOOLBAR_HEIGHT);
    place_window(&window, x, y)?;
    *inner.placement_anchor.lock() = Some(anchor);
    candidate.account_epoch = inner.capture_account_epoch.load(Ordering::SeqCst);
    *current = Some(candidate.clone());
    *inner.handoff_candidate_id.lock() = None;
    *inner.action_result.lock() = None;
    inner.hit_rects.lock().clear();
    inner.keep_alive.store(false, Ordering::SeqCst);
    inner.interactive.store(false, Ordering::SeqCst);
    inner.interactive_generation.fetch_add(1, Ordering::SeqCst);
    *inner.idle_deadline.lock() = Some(Instant::now() + Duration::from_millis(IDLE_DISMISS_MS));
    app.emit(
        SELECTION_CANDIDATE_EVENT,
        serde_json::json!({ "candidateId": candidate.id }),
    )
    .map_err(|error| error.to_string())?;

    drop(current);
    spawn_idle_watchdog(app, inner, candidate.id);
    Ok(())
}

/// Idle countdown for one candidate.
///
/// This replaced a single `sleep(IDLE_DISMISS_MS)`, which could not be called
/// off — so the toolbar vanished mid-read even with the pointer resting on it.
/// Ticking lets `keep_alive` (pointer hover, a pending action, playing speech)
/// keep pushing the deadline out.
pub(super) fn spawn_idle_watchdog<R: Runtime>(
    app: &AppHandle<R>,
    inner: &Arc<SelectionToolbarInner>,
    candidate_id: String,
) {
    let app = app.clone();
    let inner = inner.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(IDLE_TICK_MS)).await;
            let still_current = inner
                .candidate
                .lock()
                .as_ref()
                .is_some_and(|current| current.id == candidate_id);
            if !still_current {
                return;
            }
            if inner.keep_alive.load(Ordering::SeqCst) {
                *inner.idle_deadline.lock() =
                    Some(Instant::now() + Duration::from_millis(IDLE_DISMISS_MS));
                continue;
            }
            if idle_deadline_passed(&inner, Instant::now()) {
                dismiss_matching_capture(
                    &app,
                    &inner,
                    DismissReason::Idle,
                    None,
                    Some(&candidate_id),
                );
                return;
            }
        }
    });
}

pub(super) fn idle_deadline_passed(inner: &SelectionToolbarInner, now: Instant) -> bool {
    inner
        .idle_deadline
        .lock()
        .is_some_and(|deadline| now >= deadline)
}

pub(super) fn ensure_window<R: Runtime>(app: &AppHandle<R>) -> Result<WebviewWindow<R>, String> {
    if crate::pet_window::overlay_panel_is_destroying(
        crate::pet_window::OverlayPanelRole::SelectionToolbar,
    ) {
        return Err("selection toolbar is still closing".to_string());
    }
    if let Some(window) = app.get_webview_window(SELECTION_TOOLBAR_LABEL) {
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(
        app,
        SELECTION_TOOLBAR_LABEL,
        WebviewUrl::App("selection-toolbar".into()),
    )
    .transparent(true)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .visible(false)
    .inner_size(MIN_TOOLBAR_WIDTH, MIN_TOOLBAR_HEIGHT)
    .build()
    .map_err(|error| error.to_string())?;
    let _ = window.remove_menu();

    // AWAITED, and fail-closed. `run_on_main_thread` only *enqueues*, so the
    // conversion could lose a race against the first `reveal` and briefly put
    // an ordinary — activating — NSWindow on screen; and because the old code
    // only logged a warning, a failed conversion left the toolbar running as a
    // focus-stealing normal window for the rest of the session. Closing the
    // window and returning the error means `selection_toolbar_start` reports
    // the failure instead of silently degrading.
    #[cfg(target_os = "macos")]
    if let Err(error) = crate::pet_window::configure_overlay_panel(
        &window,
        crate::pet_window::OverlayPanelRole::SelectionToolbar,
    ) {
        let _ = window.close();
        return Err(format!("selection toolbar NSPanel setup failed: {error}"));
    }
    #[cfg(target_os = "windows")]
    crate::window_utils::apply_windows_no_activate(&window)?;

    Ok(window)
}

#[cfg(target_os = "windows")]
pub(super) fn set_windows_interactive(
    window: &WebviewWindow,
    interactive: bool,
) -> Result<(), String> {
    use windows::Win32::UI::WindowsAndMessaging::{WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW};
    crate::window_utils::apply_windows_ex_style(window, "selection toolbar", |current| {
        if interactive {
            current & !(WS_EX_NOACTIVATE.0 as i32) | WS_EX_TOOLWINDOW.0 as i32
        } else {
            current | WS_EX_NOACTIVATE.0 as i32 | WS_EX_TOOLWINDOW.0 as i32
        }
    })
}

/// Every display, in desktop units, primary first (the last-resort anchor in
/// `desktop_space::resolve_anchor` is the first display's work area). Shared
/// with the other desktop overlays (chat copilot, pet).
pub(crate) fn desktop_monitors<R: Runtime>(app: &AppHandle<R>) -> Vec<DesktopMonitor> {
    let primary = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| *monitor.position());
    let mut monitors: Vec<(bool, DesktopMonitor)> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|monitor| {
            let position = monitor.position();
            let size = monitor.size();
            let work = monitor.work_area();
            (
                primary == Some(*position),
                DesktopMonitor::from_tao(
                    Rect {
                        x: position.x,
                        y: position.y,
                        width: size.width as i32,
                        height: size.height as i32,
                    },
                    Rect {
                        x: work.position.x,
                        y: work.position.y,
                        width: work.size.width as i32,
                        height: work.size.height as i32,
                    },
                    monitor.scale_factor(),
                    desktop_space::DESKTOP_UNITS_ARE_POINTS,
                ),
            )
        })
        .collect();
    monitors.sort_by_key(|(is_primary, _)| !*is_primary);
    monitors.into_iter().map(|(_, monitor)| monitor).collect()
}

/// Move an overlay window to a top-left corner given in desktop units.
///
/// macOS takes it as a *logical* position, which tao applies as global points
/// unchanged. A physical position there is divided by the scale of the display
/// the window is currently on, which misplaces it whenever the target display
/// has another scale. Elsewhere desktop units are already physical pixels.
pub(crate) fn place_window<R: Runtime>(
    window: &WebviewWindow<R>,
    x: i32,
    y: i32,
) -> Result<(), String> {
    let result = if desktop_space::DESKTOP_UNITS_ARE_POINTS {
        window.set_position(tauri::LogicalPosition::new(f64::from(x), f64::from(y)))
    } else {
        window.set_position(tauri::PhysicalPosition::new(x, y))
    };
    result.map_err(|error| error.to_string())
}

/// Place the toolbar for `anchor` (desktop units) given its renderer-measured
/// size (logical CSS pixels). Returns the top-left corner in desktop units.
pub(super) fn toolbar_position<R: Runtime>(
    app: &AppHandle<R>,
    anchor: Rect,
    width: f64,
    height: f64,
) -> (i32, i32, ToolbarPlacement) {
    position_on_monitors(anchor, width, height, &desktop_monitors(app))
}

/// Hit-test against the toolbar's *opaque content*, not the window.
///
/// The window is intentionally larger than the pill so the drop shadow and the
/// enter/exit scale have room. That surplus is fully transparent, and Tauri
/// cannot make part of a window click-through — so treating the whole window as
/// "inside" turned the margin into a dead zone: clicks there neither pressed a
/// button nor dismissed the toolbar.
///
/// The content is more than the pill, though. While the language list is open
/// it is a sibling of the capsule inside the same window, so testing the
/// capsule alone made every click in that list read as "the user moved on":
/// `dismiss(Interrupted)` cleared the candidate before the click's own handler
/// could run, and choosing a language failed with a stale candidate. Falls back
/// to the window box until the renderer has reported anything (i.e. before the
/// first measure).
pub(super) fn point_inside_toolbar<R: Runtime>(
    app: &AppHandle<R>,
    inner: &Arc<SelectionToolbarInner>,
    x: i32,
    y: i32,
) -> bool {
    // Every click and scroll on the desktop asks this. Each question to the
    // window below takes a turn on the main thread.
    if !inner.on_screen.load(Ordering::SeqCst) {
        return false;
    }
    let Some(window) = app.get_webview_window(SELECTION_TOOLBAR_LABEL) else {
        return false;
    };
    if !window.is_visible().unwrap_or(false) {
        return false;
    }
    let Ok(position) = window.outer_position() else {
        return false;
    };
    let Ok(size) = window.outer_size() else {
        return false;
    };
    // The pointer arrives in desktop units (points on macOS), so the window is
    // measured in the same units — tao's `outer_position` on macOS is points
    // times the window's own scale, and comparing the two directly put the
    // "inside the toolbar" test at the wrong place on any Retina display.
    let window_scale = window.scale_factor().unwrap_or(1.0);
    let frame = desktop_space::window_frame(
        (position.x, position.y),
        (size.width, size.height),
        window_scale,
        desktop_space::DESKTOP_UNITS_ARE_POINTS,
    );
    let content_scale =
        desktop_space::window_content_scale(window_scale, desktop_space::DESKTOP_UNITS_ARE_POINTS);
    let origin = (frame.x, frame.y);
    let rects = inner.hit_rects.lock();
    if rects.is_empty() {
        let whole = Rect {
            x: 0,
            y: 0,
            width: frame.width,
            height: frame.height,
        };
        return point_in_window_rect(origin, whole, x, y);
    }
    point_in_any_rect(origin, &rects, content_scale, x, y)
}

/// Tear down the current candidate.
///
/// `Interrupted` hides immediately — the user clicked, typed or scrolled
/// somewhere else, and an always-on-top pill fading over whatever they just
/// touched reads as lag, not polish. `Idle` and `Completed` get a short grace
/// period so the renderer's exit animation is actually seen; the generation
/// counter makes that delayed hide a no-op if a fresh selection has already
/// claimed the window.
///
/// With nothing on offer and nothing on screen this only ends the captures in
/// flight. The monitor calls it for every click, scroll and caret movement in
/// any application, and the window has nothing to do for those.
pub(super) fn dismiss<R: Runtime>(
    app: &AppHandle<R>,
    inner: &Arc<SelectionToolbarInner>,
    reason: DismissReason,
) {
    dismiss_matching_capture(app, inner, reason, None, None);
}

/// Take the candidate on offer away, with everything that belongs to it.
///
/// Returns the generation this ended, for the window to go with it, or `None`
/// when there was nothing to end: the caller's capture or candidate is no longer
/// the current one, or nothing is offered or on screen.
pub(super) fn retire_candidate(
    inner: &SelectionToolbarInner,
    current: &mut Option<ExternalSelectionCandidate>,
    capture: Option<u64>,
    candidate_id: Option<&str>,
) -> Option<u64> {
    if capture.is_some_and(|generation| !capture_is_current(inner, generation))
        || candidate_id
            .is_some_and(|id| !current.as_ref().is_some_and(|candidate| candidate.id == id))
    {
        return None;
    }
    inner.capture_generation.fetch_add(1, Ordering::SeqCst);
    if current.is_none() && !inner.on_screen.load(Ordering::SeqCst) {
        return None;
    }
    let generation = inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
    *current = None;
    *inner.handoff_candidate_id.lock() = None;
    *inner.action_result.lock() = None;
    *inner.pending_shortcut.lock() = None;
    inner.hit_rects.lock().clear();
    *inner.idle_deadline.lock() = None;
    inner.keep_alive.store(false, Ordering::SeqCst);
    inner.interactive.store(false, Ordering::SeqCst);
    inner.interactive_generation.fetch_add(1, Ordering::SeqCst);
    Some(generation)
}

pub(super) fn dismiss_matching_capture<R: Runtime>(
    app: &AppHandle<R>,
    inner: &Arc<SelectionToolbarInner>,
    reason: DismissReason,
    capture: Option<u64>,
    candidate_id: Option<&str>,
) {
    let mut current = inner.candidate.lock();
    let Some(generation) = retire_candidate(inner, &mut current, capture, candidate_id) else {
        return;
    };

    let Some(window) = app.get_webview_window(SELECTION_TOOLBAR_LABEL) else {
        inner.on_screen.store(false, Ordering::SeqCst);
        return;
    };
    // Cancel any reveal still queued on the AppKit thread. Without this a
    // reveal in flight when a dismiss lands would run afterwards and leave the
    // capsule on screen until the *next* dismiss.
    #[cfg(target_os = "macos")]
    crate::pet_window::cancel_overlay_panel_reveal(
        crate::pet_window::OverlayPanelRole::SelectionToolbar,
    );
    // Surrendering key here is not optional: a dismiss that arrives while the
    // language list is open would otherwise leave a hidden panel holding the
    // keyboard.
    #[cfg(target_os = "macos")]
    let _ = crate::pet_window::set_overlay_panel_key(&window, false, None, None);
    let _ = window.emit_to(
        EventTarget::webview_window(SELECTION_TOOLBAR_LABEL),
        SELECTION_DISMISS_EVENT,
        DismissPayload { reason },
    );
    if !reason.is_animated() {
        if window.hide().is_ok() {
            inner.on_screen.store(false, Ordering::SeqCst);
        }
        return;
    }

    drop(current);
    let app = app.clone();
    let inner = inner.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(EXIT_ANIMATION_MS)).await;
        let current = inner.candidate.lock();
        if !delayed_hide_is_current(&inner, generation, current.as_ref()) {
            return;
        }
        let hidden = app
            .get_webview_window(SELECTION_TOOLBAR_LABEL)
            .is_none_or(|window| window.hide().is_ok());
        if hidden {
            inner.on_screen.store(false, Ordering::SeqCst);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_deadline_only_fires_once_it_is_actually_past() {
        let inner = SelectionToolbarInner::default();
        let now = Instant::now();
        *inner.idle_deadline.lock() = Some(now + Duration::from_millis(IDLE_DISMISS_MS));
        assert!(!idle_deadline_passed(&inner, now));
        assert!(idle_deadline_passed(
            &inner,
            now + Duration::from_millis(IDLE_DISMISS_MS + 1)
        ));
        // No deadline (freshly dismissed) never expires.
        *inner.idle_deadline.lock() = None;
        assert!(!idle_deadline_passed(
            &inner,
            now + Duration::from_secs(3600)
        ));
    }

    #[test]
    fn animated_dismiss_cannot_hide_a_new_selection() {
        let inner = SelectionToolbarInner::default();
        let snapshot = build_text_selection("hello", "TextEdit", None, None).unwrap();
        let candidate =
            ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility);
        let dismissed_generation = inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(delayed_hide_is_current(&inner, dismissed_generation, None));
        assert!(!delayed_hide_is_current(
            &inner,
            dismissed_generation,
            Some(&candidate)
        ));
        inner.generation.fetch_add(1, Ordering::SeqCst);
        assert!(!delayed_hide_is_current(&inner, dismissed_generation, None));
    }
}

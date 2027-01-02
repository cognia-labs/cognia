//! The desktop region picker's window shell (plan
//! `docs/plans/2026-11-17-cross-platform-desktop-region-picker.md`, D4/D11).
//!
//! Everything that decides anything — the session slot, the freeze, hit
//! tests, cropping, references — lives in
//! `cognia_automation::automation::region_pick`. This file owns only what
//! needs Tauri:
//!
//! - the overlay window (`region-picker`): pre-warmed while enabled, converted
//!   to a key-capable, non-activating NSPanel at screen-saver level on macOS,
//!   a top-most tool window on Windows; placed over the frozen display and
//!   revealed only once the overlay has decoded the frozen frame;
//! - who may call what: every command checks the calling webview's label
//!   (the overlay's commands answer only the overlay, results only `main`);
//! - what is hidden for the freeze and restored afterwards (the selection
//!   toolbar, the main window when the picker was opened from it, Windows'
//!   foreground window);
//! - ending a session from outside: the automation kill switch, an account
//!   switch, a display change, the overlay losing the keyboard;
//! - the notices to `main`: a result id when the user confirmed, an end
//!   notice with a fixed code when the session ended otherwise. No image,
//!   title or control text ever travels in an event or a log line.
//!
//! The frozen frame reaches the overlay as a binary IPC response
//! (`region_picker_frame`) rather than a custom URI scheme: the command is
//! scoped by the overlay's capability file and its label check, and dies with
//! the session like everything else here.

use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{
    AppHandle, Emitter, EventTarget, Listener, Manager, Runtime, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::automation::kill_switch::KILL_SWITCH_EVENT;
use crate::automation::platform::shared::desktop_space;
use crate::automation::region_pick::geometry::CssPoint;
use crate::automation::region_pick::metrics::{HostMemorySampler, HoverOutcome, SessionMetrics};
use crate::automation::region_pick::rollout::RegionPickerPreferences;
use crate::automation::region_pick::session::{CancelOutcome, ResultMeta, Ticket};
use crate::automation::region_pick::{
    ConfirmRequest, HoverReply, PickCapabilities, PickError, PickSource, Picked, PortalOutcome,
    RegionPicker, SessionView,
};
use crate::pet_window::OverlayPanelRole;
use crate::selection_toolbar::{SelectionToolbarState, SELECTION_TOOLBAR_LABEL};

pub const REGION_PICKER_LABEL: &str = "region-picker";
const MAIN_LABEL: &str = "main";

/// To the overlay: a new session, or the same session re-frozen on another
/// display. Payload: [`SessionView`].
pub const SESSION_EVENT: &str = "region-picker://session";
/// To the overlay and `main`: the session is over. Payload: [`EndedNotice`].
pub const ENDED_EVENT: &str = "region-picker://ended";
/// To `main`: a confirmed selection is waiting. Payload: [`ResultNotice`].
pub const RESULT_EVENT: &str = "region-picker://result";
/// To `main`: where the area framed for a background window is. Nothing is
/// kept for it to take.
pub const AREA_EVENT: &str = "region-picker://area";
/// To `main` and the selection toolbar: the switches changed, so entry points
/// appear or disappear. Payload: [`PickCapabilities`].
pub const CAPABILITIES_EVENT: &str = "region-picker://capabilities";

const PANEL_ROLE: OverlayPanelRole = OverlayPanelRole::RegionPicker;
/// Time for the window server to take a just-hidden window off the screen
/// before the display is captured.
const HIDE_SETTLE: Duration = Duration::from_millis(90);
/// The overlay must have decoded the frame by then, or the session fails
/// rather than leaving the user with nothing on screen and the slot taken.
const READY_TIMEOUT: Duration = Duration::from_secs(4);
/// After the session ends, how long the overlay may stay up waiting for the
/// pointer release that belongs to it (plan §3, "吃掉对应的抬起事件").
const RELEASE_GRACE: Duration = Duration::from_millis(1500);
/// Keyboard focus may flicker while the panel is revealed; only a loss after
/// this long ends the session.
const BLUR_GRACE: Duration = Duration::from_millis(400);
const WATCH_TICK: Duration = Duration::from_millis(300);
/// Watchdog ticks between host memory samples (plan §6 诊断).
const MEMORY_SAMPLE_EVERY: u32 = 3;
/// Nobody frames a region for this long; an overlay still up is stuck.
const MAX_SESSION: Duration = Duration::from_secs(10 * 60);

/// Why a session ended, as `main` and the overlay are told.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EndReason {
    /// The user confirmed; a [`ResultNotice`] went to `main`.
    Completed,
    /// `Esc`, the cancel button, or the caller.
    Cancelled,
    /// The freeze, the overlay or a confirmation failed; see `code`.
    Failed,
    KillSwitch,
    AccountChanged,
    DisplayChanged,
    /// Another application took the keyboard (Cmd-Tab, a space switch).
    FocusLost,
    /// [`MAX_SESSION`] elapsed.
    TimedOut,
    /// The picker was switched off in Settings while the session ran.
    Disabled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndedNotice {
    /// `None` when the session never got a slot (busy, unsupported, a missing
    /// permission).
    pub session_id: Option<String>,
    pub source: PickSource,
    pub reason: EndReason,
    /// The [`PickError`] for `Failed`, with its fixed `code`.
    pub error: Option<PickError>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultNotice {
    pub result_id: String,
    pub source: PickSource,
}

/// What the shell put away for the session and gives back at the end.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Restore {
    /// The main window was visible and was hidden because the picker was
    /// opened from it.
    hid_main: bool,
    /// Windows: the window that was in the foreground before the overlay took
    /// it, as a raw HWND.
    previous_foreground: Option<isize>,
}

/// A monitor's identity for change detection: origin, size, scale bits.
type MonitorSignature = Vec<(i32, i32, u32, u32, u64)>;

struct LiveSession {
    ticket: Ticket,
    /// `None` while the display is being frozen.
    view: Option<SessionView>,
    /// When the current view was installed, for [`READY_TIMEOUT`].
    view_since: Instant,
    revealed_generation: Option<u64>,
    revealed_at: Option<Instant>,
    /// The overlay has reported keyboard focus at least once. Losing focus
    /// only ends a session after this, so a platform that never reports a
    /// panel as focused cannot end every session at once.
    seen_focused: bool,
    panel_generation: u64,
    restore: Restore,
    monitors: MonitorSignature,
    /// When the start request reached the host: the reveal latency counts
    /// from here.
    started_at: Instant,
    /// The overlay asked to follow the pointer to another display and has not
    /// shown it yet.
    follow_requested_at: Option<Instant>,
    metrics: SessionMetrics,
}

struct PendingRelease {
    session_id: String,
    restore: Restore,
    /// Disable can own `start_lock` while the renderer is swallowing a press.
    /// Keep the acknowledgment with its session so a late release is harmless.
    pointer_released: Arc<tokio::sync::Notify>,
}

/// Tauri state for the picker. One per process.
pub struct RegionPickerState {
    picker: Arc<RegionPicker>,
    live: Mutex<Option<LiveSession>>,
    release: Mutex<Option<PendingRelease>>,
    /// Serialises synchronous shell teardown against session start so a
    /// retiring session finishes invalidating its panel/toolbar/release state
    /// before the next session can observe a freed `PickStore` slot (#23).
    lifecycle_lock: Mutex<()>,
    /// Serialises starts, confirm teardown, prewarm and native window removal.
    start_lock: tokio::sync::Mutex<()>,
    /// Order preference writes through native removal. Saving must be able to
    /// cancel a start immediately, even while it owns `start_lock` to freeze.
    preferences_lock: tokio::sync::Mutex<()>,
}

impl Default for RegionPickerState {
    fn default() -> Self {
        Self {
            picker: Arc::new(RegionPicker::new()),
            live: Mutex::new(None),
            release: Mutex::new(None),
            lifecycle_lock: Mutex::new(()),
            start_lock: tokio::sync::Mutex::new(()),
            preferences_lock: tokio::sync::Mutex::new(()),
        }
    }
}

/* ── Pure policy ───────────────────────────────────────────────────────── */

/// Which window may open the picker from which entry point.
fn start_allowed(label: &str, source: PickSource) -> bool {
    match source {
        PickSource::SelectionToolbar => label == SELECTION_TOOLBAR_LABEL,
        PickSource::Composer | PickSource::Shortcut | PickSource::WindowArea => label == MAIN_LABEL,
    }
}

/// `main` (its own cancel) and the overlay (`Esc`, the cancel button). The
/// selection toolbar only starts: it is hidden for the whole session.
fn cancel_allowed(label: &str) -> bool {
    matches!(label, MAIN_LABEL | REGION_PICKER_LABEL)
}

fn require_label(label: &str, expected: &str) -> Result<(), PickError> {
    if label == expected {
        Ok(())
    } else {
        Err(PickError::Forbidden)
    }
}

/// Whether the overlay losing the keyboard ends the session now.
fn blur_ends_session(
    revealed_at: Option<Instant>,
    seen_focused: bool,
    focused: bool,
    now: Instant,
) -> bool {
    !focused
        && seen_focused
        && revealed_at.is_some_and(|at| now.saturating_duration_since(at) >= BLUR_GRACE)
}

/// Whether the overlay has failed to show the current view in time.
fn ready_overdue(
    view_generation: Option<u64>,
    revealed_generation: Option<u64>,
    view_since: Instant,
    now: Instant,
) -> bool {
    view_generation.is_some()
        && revealed_generation != view_generation
        && now.saturating_duration_since(view_since) >= READY_TIMEOUT
}

fn signature_of(monitors: &[tauri::Monitor]) -> MonitorSignature {
    let mut signature: MonitorSignature = monitors
        .iter()
        .map(|monitor| {
            (
                monitor.position().x,
                monitor.position().y,
                monitor.size().width,
                monitor.size().height,
                monitor.scale_factor().to_bits(),
            )
        })
        .collect();
    signature.sort_unstable();
    signature
}

fn monitor_signature<R: Runtime>(app: &AppHandle<R>) -> MonitorSignature {
    signature_of(&app.available_monitors().unwrap_or_default())
}

/// Desktop units on this platform → the window's frame.
fn place_overlay<R: Runtime>(window: &WebviewWindow<R>, view: &SessionView) -> Result<(), String> {
    let bounds = view.display.desktop_bounds;
    let (width, height) = (f64::from(bounds.width), f64::from(bounds.height));
    let sized = if desktop_space::DESKTOP_UNITS_ARE_POINTS {
        window.set_size(tauri::LogicalSize::new(width, height))
    } else {
        window.set_size(tauri::PhysicalSize::new(width, height))
    };
    sized.map_err(|error| error.to_string())?;
    crate::selection_toolbar::place_window(window, bounds.x, bounds.y)
}

/* ── Platform focus helpers ────────────────────────────────────────────── */

#[cfg(target_os = "windows")]
fn foreground_window() -> Option<isize> {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    // SAFETY: a pure query; a null handle (lock screen, UAC) is filtered.
    let hwnd = unsafe { GetForegroundWindow() };
    (!hwnd.0.is_null()).then_some(hwnd.0 as isize)
}

#[cfg(not(target_os = "windows"))]
fn foreground_window() -> Option<isize> {
    None
}

#[cfg(target_os = "windows")]
fn restore_foreground(hwnd: isize) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};
    let hwnd = HWND(hwnd as *mut core::ffi::c_void);
    // SAFETY: `IsWindow` guards a handle that closed during the session;
    // `SetForegroundWindow` is allowed because this process owns the
    // foreground (the overlay) at this moment.
    unsafe {
        if IsWindow(Some(hwnd)).as_bool() {
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn restore_foreground(_hwnd: isize) {}

/* ── Overlay window ────────────────────────────────────────────────────── */

/// Caller holds `start_lock`. Keep the overlay while enabled, since building
/// a webview costs far more than the 300 ms entry budget (plan §3).
fn ensure_overlay<R: Runtime>(app: &AppHandle<R>) -> Result<WebviewWindow<R>, String> {
    if crate::pet_window::overlay_panel_is_destroying(PANEL_ROLE) {
        return Err("region picker: previous overlay is still closing".into());
    }
    if let Some(window) = app.get_webview_window(REGION_PICKER_LABEL) {
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(
        app,
        REGION_PICKER_LABEL,
        WebviewUrl::App("selection-toolbar/region-picker".into()),
    )
    // Transparent, so a frame left over from the previous session can only
    // ever show the live screen, never a stale image.
    .transparent(true)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .focused(false)
    .visible(false)
    .visible_on_all_workspaces(true)
    // The first click lands on the overlay, never on the app underneath.
    .accept_first_mouse(true)
    .inner_size(800.0, 600.0)
    .build()
    .map_err(|error| error.to_string())?;
    let _ = window.remove_menu();
    // A re-freeze captures another display while the overlay is up on this
    // one; keep the overlay out of every capture regardless.
    if let Err(error) =
        crate::recorder_window::capture_exclusion::set_capture_excluded(&window, true)
    {
        log::warn!("region picker: overlay stays capturable ({error})");
    }
    if let Err(error) = crate::pet_window::configure_overlay_panel(&window, PANEL_ROLE) {
        let _ = crate::pet_window::detach_overlay_panel(&window);
        let _ = window.close();
        return Err(format!("region picker NSPanel setup failed: {error}"));
    }
    #[cfg(target_os = "windows")]
    crate::window_utils::apply_windows_tool_window(&window)?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(focused) = event {
            note_focus(&handle, *focused);
        }
    });
    Ok(window)
}

/// The startup timer or an earlier enable may fire after a disable. Re-read
/// the switch *under* the same lock that owns the label until removal.
async fn prewarm_if_enabled(
    start_lock: &tokio::sync::Mutex<()>,
    supported: impl FnOnce() -> bool,
    uses_system_portal: bool,
    build: impl FnOnce() -> Result<(), String>,
) {
    let _transition = start_lock.lock().await;
    if uses_system_portal || !supported() {
        return;
    }
    if let Err(error) = build() {
        log::warn!("region picker: overlay pre-warm failed: {error}");
    }
}

async fn prewarm<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(desktop)]
    if crate::window_behavior::background_smoke() {
        return;
    }
    let state = app.state::<RegionPickerState>();
    prewarm_if_enabled(
        &state.start_lock,
        || state.picker.capabilities().supported,
        state.picker.uses_system_portal(),
        || ensure_overlay(app).map(|_| ()),
    )
    .await;
}

fn note_focus<R: Runtime>(app: &AppHandle<R>, focused: bool) {
    let state = app.state::<RegionPickerState>();
    let ending = {
        let mut live = state.live.lock();
        let Some(session) = live.as_mut() else {
            return;
        };
        if focused {
            session.seen_focused = true;
            None
        } else if blur_ends_session(
            session.revealed_at,
            session.seen_focused,
            false,
            Instant::now(),
        ) {
            Some(session.ticket.session_id.clone())
        } else {
            None
        }
    };
    if let Some(session_id) = ending {
        // Off the main thread: `on_window_event` runs on AppKit/Win32 UI thread
        // and must never block on `lifecycle_lock` or `start_lock` (#23).
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            cancel_and_end_session(&handle, &session_id, EndReason::FocusLost, None, false);
        });
    }
}

/// Hide the overlay and hand back what the session put away. Caller MUST hold
/// `state.start_lock` so no concurrent `region_picker_start` can interleave
/// between taking `PendingRelease` and hiding/restoring windows (#23).
fn release_overlay_holding_start_lock<R: Runtime>(app: &AppHandle<R>, session_id: Option<&str>) {
    let state = app.state::<RegionPickerState>();
    let pending = {
        let _lifecycle = state.lifecycle_lock.lock();
        if state.live.lock().is_some() {
            return;
        }
        let mut release = state.release.lock();
        match (release.as_ref(), session_id) {
            (Some(pending), Some(id)) if pending.session_id != id => return,
            (None, _) => return,
            _ => release.take(),
        }
    };
    let Some(pending) = pending else {
        return;
    };
    if let Some(window) = app.get_webview_window(REGION_PICKER_LABEL) {
        // Surrender the keyboard before hiding, or a hidden key panel keeps it.
        let _ = crate::pet_window::set_overlay_panel_key(&window, false, None, None);
        let _ = window.hide();
    }
    if pending.restore.hid_main {
        crate::window_utils::bring_main_window_to_front(app);
    } else if let Some(hwnd) = pending.restore.previous_foreground {
        restore_foreground(hwnd);
    }
}

fn release_signal(
    release: &Mutex<Option<PendingRelease>>,
    session_id: Option<&str>,
) -> Option<Arc<tokio::sync::Notify>> {
    release
        .lock()
        .as_ref()
        .filter(|pending| session_id.is_none_or(|id| pending.session_id == id))
        .map(|pending| Arc::clone(&pending.pointer_released))
}

/// Acquire `start_lock` before releasing the overlay so Session 1's hide/restore
/// cannot race Session 2's start and reveal (#23).
async fn release_overlay<R: Runtime>(app: &AppHandle<R>, session_id: &str) {
    let state = app.state::<RegionPickerState>();
    // Signal before locking: disable may be waiting for this acknowledgment
    // with the lock held. Only the lock owner may hide and restore windows.
    if let Some(signal) = release_signal(&state.release, Some(session_id)) {
        signal.notify_one();
    }
    let _transition = state.start_lock.lock().await;
    release_overlay_holding_start_lock(app, Some(session_id));
}

/// Drain a concurrent start/build before looking up the window. The renderer
/// gets the same bounded pointer-release grace as a normal session end.
async fn retirement_guard<'a>(
    start_lock: &'a tokio::sync::Mutex<()>,
    release: &Mutex<Option<PendingRelease>>,
    visible: impl FnOnce() -> bool,
) -> tokio::sync::MutexGuard<'a, ()> {
    let transition = start_lock.lock().await;
    if let Some(signal) = release_signal(release, None) {
        if visible() {
            let _ = tokio::time::timeout(RELEASE_GRACE, signal.notified()).await;
        }
    }
    transition
}

/// Called after cancelling the session, with preference writes serialized.
/// Keep the label reserved until the manager has actually removed it.
async fn retire_overlay<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<RegionPickerState>();
    let _transition = retirement_guard(&state.start_lock, &state.release, || {
        app.get_webview_window(REGION_PICKER_LABEL)
            .is_some_and(|window| window.is_visible().unwrap_or(false))
    })
    .await;
    release_overlay_holding_start_lock(app, None);
    if !state.picker.uses_system_portal() {
        if let Err(error) =
            crate::pet_window::destroy_overlay_panel(app, REGION_PICKER_LABEL, PANEL_ROLE).await
        {
            // The preference was saved. The panel helper guards timed-out
            // labels until removal, so do not report a failed save.
            log::warn!("region picker: overlay removal failed: {error}");
        }
    }
}

/// Atomically cancel a session in the picker and commit its shell teardown
/// under `lifecycle_lock` so no concurrent `region_picker_start` can claim the
/// freed slot ahead of panel/toolbar/release cleanup (#23).
fn cancel_and_end_session<R: Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
    reason: EndReason,
    error: Option<PickError>,
    revoke_results: bool,
) -> bool {
    let state = app.state::<RegionPickerState>();
    let live = {
        let _lifecycle = state.lifecycle_lock.lock();
        let cancelled = matches!(state.picker.cancel(session_id), CancelOutcome::Cancelled(_));
        if cancelled && revoke_results {
            state.picker.revoke_results();
        }
        let taken = take_live_and_teardown_shell(app, &state, session_id);
        if !cancelled && taken.is_none() {
            return false;
        }
        taken
    };
    if let Some(live) = live {
        finalize_ended_session(app, session_id, live, reason, error);
    }
    true
}

/// Cancel whatever session is currently open (kill switch / disabled switch)
/// and tear down its shell state atomically under `lifecycle_lock` (#23).
fn cancel_any_and_end_session<R: Runtime>(
    app: &AppHandle<R>,
    reason: EndReason,
    revoke_results: bool,
) -> usize {
    let state = app.state::<RegionPickerState>();
    let (ended, revoked) = {
        let _lifecycle = state.lifecycle_lock.lock();
        let cancelled = state.picker.cancel_any();
        let revoked = if revoke_results {
            state.picker.revoke_results()
        } else {
            0
        };
        let ended = cancelled.and_then(|ticket| {
            let live = take_live_and_teardown_shell(app, &state, &ticket.session_id)?;
            Some((ticket.session_id, live))
        });
        (ended, revoked)
    };
    if let Some((session_id, live)) = ended {
        finalize_ended_session(app, &session_id, live, reason, None);
    }
    revoked
}

/// Synchronous shell teardown step — caller MUST hold `state.lifecycle_lock`.
fn take_live_and_teardown_shell<R: Runtime>(
    app: &AppHandle<R>,
    state: &RegionPickerState,
    session_id: &str,
) -> Option<LiveSession> {
    let live = {
        let mut live = state.live.lock();
        if live
            .as_ref()
            .is_some_and(|session| session.ticket.session_id == session_id)
        {
            live.take()
        } else {
            None
        }
    }?;
    // Cancel ONLY this session's panel generation and resume ONLY this
    // session's selection-toolbar pause (#23).
    crate::pet_window::cancel_overlay_panel_reveal_if_generation(PANEL_ROLE, live.panel_generation);
    app.state::<SelectionToolbarState>()
        .resume_after_region_pick(session_id);
    *state.release.lock() = Some(PendingRelease {
        session_id: session_id.to_string(),
        restore: live.restore.clone(),
        pointer_released: Arc::new(tokio::sync::Notify::new()),
    });
    Some(live)
}

fn finalize_ended_session<R: Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
    live: LiveSession,
    reason: EndReason,
    error: Option<PickError>,
) {
    let notice = EndedNotice {
        session_id: Some(session_id.to_string()),
        source: live.ticket.source,
        reason,
        error: error.clone(),
    };
    let _ = app.emit_to(
        EventTarget::webview_window(REGION_PICKER_LABEL),
        ENDED_EVENT,
        notice.clone(),
    );
    if reason != EndReason::Completed {
        let _ = app.emit_to(EventTarget::webview_window(MAIN_LABEL), ENDED_EVENT, notice);
    }
    log::info!(
        "region picker: session end platform={} source={:?} reason={:?} code={} duration_ms={} {}",
        std::env::consts::OS,
        live.ticket.source,
        reason,
        error
            .as_ref()
            .map(error_code)
            .unwrap_or_else(|| "none".into()),
        live.started_at.elapsed().as_millis(),
        live.metrics.summary(),
    );

    let handle = app.clone();
    let id = session_id.to_string();
    // Query `is_visible()` inside the spawned task rather than synchronously on
    // the caller's thread (e.g. a main-thread `KILL_SWITCH_EVENT` callback) (#23).
    tauri::async_runtime::spawn(async move {
        let visible = handle
            .get_webview_window(REGION_PICKER_LABEL)
            .and_then(|window| window.is_visible().ok())
            .unwrap_or(false);
        if visible {
            tokio::time::sleep(RELEASE_GRACE).await;
        }
        release_overlay(&handle, &id).await;
    });
}

/// End the live session `session_id` (already finished in `region_picker_confirm`
/// while holding `start_lock`): commit shell teardown under `lifecycle_lock`,
/// notify the overlay and `main`, and schedule release.
fn end_session<R: Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
    reason: EndReason,
    error: Option<PickError>,
) {
    let state = app.state::<RegionPickerState>();
    let live = {
        let _lifecycle = state.lifecycle_lock.lock();
        take_live_and_teardown_shell(app, &state, session_id)
    };
    let Some(live) = live else {
        return;
    };
    finalize_ended_session(app, session_id, live, reason, error);
}

/// The error's wire `code`, for log lines that must carry nothing else.
fn error_code(error: &PickError) -> String {
    serde_json::to_value(error)
        .ok()
        .and_then(|value| {
            value
                .get("code")
                .and_then(|code| code.as_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "unknown".into())
}

/// Tell `main` a start was refused before there was a session.
fn notify_refused<R: Runtime>(app: &AppHandle<R>, source: PickSource, error: &PickError) {
    log::info!(
        "region picker: start refused platform={} source={source:?} code={}",
        std::env::consts::OS,
        error_code(error),
    );
    let _ = app.emit_to(
        EventTarget::webview_window(MAIN_LABEL),
        ENDED_EVENT,
        EndedNotice {
            session_id: None,
            source,
            reason: EndReason::Failed,
            error: Some(error.clone()),
        },
    );
}

/// Ends the session from outside: the account, the displays, the keyboard,
/// the overlay never loading, the session going on for too long.
fn spawn_watchdog<R: Runtime>(app: &AppHandle<R>, session_id: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut memory = HostMemorySampler::new();
        let mut tick: u32 = 0;
        loop {
            tokio::time::sleep(WATCH_TICK).await;
            tick = tick.wrapping_add(1);
            let state = app.state::<RegionPickerState>();
            // Outside the lock: a refresh walks the process table. About once
            // a second is enough to see the session's peak.
            let resident = if tick % MEMORY_SAMPLE_EVERY == 0 {
                memory.sample()
            } else {
                None
            };
            if let Some(bytes) = resident {
                if let Some(session) = state
                    .live
                    .lock()
                    .as_mut()
                    .filter(|session| session.ticket.session_id == session_id)
                {
                    session.metrics.host_memory(bytes);
                }
            }
            let now = Instant::now();
            let (
                ticket,
                view_generation,
                revealed_generation,
                view_since,
                revealed_at,
                seen,
                monitors,
                started_at,
            ) = {
                let live = state.live.lock();
                let Some(session) = live.as_ref().filter(|s| s.ticket.session_id == session_id)
                else {
                    return;
                };
                (
                    session.ticket.clone(),
                    session.view.as_ref().map(|view| view.display_generation),
                    session.revealed_generation,
                    session.view_since,
                    session.revealed_at,
                    session.seen_focused,
                    session.monitors.clone(),
                    session.started_at,
                )
            };
            let ending = if cognia_companion_security::host_identity::account_binding_epoch()
                != ticket.account_epoch
            {
                Some((EndReason::AccountChanged, None))
            } else if monitor_signature(&app) != monitors {
                Some((EndReason::DisplayChanged, None))
            } else if ready_overdue(view_generation, revealed_generation, view_since, now) {
                Some((
                    EndReason::Failed,
                    Some(PickError::capture_failed("the overlay did not load")),
                ))
            } else if now.saturating_duration_since(started_at) >= MAX_SESSION {
                Some((EndReason::TimedOut, None))
            } else {
                let focused = app
                    .get_webview_window(REGION_PICKER_LABEL)
                    .and_then(|window| window.is_focused().ok())
                    .unwrap_or(false);
                if focused {
                    if let Some(session) = state.live.lock().as_mut() {
                        session.seen_focused = true;
                    }
                    None
                } else if blur_ends_session(revealed_at, seen, focused, now) {
                    Some((EndReason::FocusLost, None))
                } else {
                    None
                }
            };
            if let Some((reason, error)) = ending {
                cancel_and_end_session(
                    &app,
                    &session_id,
                    reason,
                    error,
                    reason == EndReason::AccountChanged,
                );
                return;
            }
        }
    });
}

/// Wire the picker into the app: the kill switch ends any session and drops
/// every result nobody has taken, and the overlay is pre-warmed shortly
/// after startup (not during it: startup has its own budget).
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    app.listen_any(KILL_SWITCH_EVENT, move |_| {
        let revoked = cancel_any_and_end_session(&handle, EndReason::KillSwitch, true);
        if revoked > 0 {
            log::info!("region picker: kill switch revoked {revoked} untaken result(s)");
        }
    });
    // Built from a runtime thread, as `region_picker_start` would: building a
    // webview inside a main-thread callback can deadlock on Windows.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        prewarm(&handle).await;
    });
}

/* ── Commands ──────────────────────────────────────────────────────────── */

/// What this desktop can do; every entry point reads it before it shows.
#[tauri::command]
pub fn region_picker_capabilities(state: State<'_, RegionPickerState>) -> PickCapabilities {
    state.picker.capabilities()
}

/// Save the Settings switches (plan §6 回滚). `main` only. Entry points in
/// `main` and the selection toolbar hear [`CAPABILITIES_EVENT`]; a session
/// running when the picker is switched off ends, and switching it on
/// pre-warms the overlay so the first session is not a cold one.
///
/// Async, so it runs on the runtime rather than the main thread: saving
/// syncs the file to disk, which can stall on a busy disk.
#[tauri::command]
pub async fn region_picker_set_preferences(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    preferences: RegionPickerPreferences,
) -> Result<PickCapabilities, PickError> {
    require_label(window.label(), MAIN_LABEL)?;
    let _preferences = state.preferences_lock.lock().await;
    let picker = Arc::clone(&state.picker);
    let capabilities =
        tauri::async_runtime::spawn_blocking(move || picker.set_preferences(preferences))
            .await
            .map_err(|error| PickError::PreferencesFailed {
                message: format!("save task: {error}"),
            })??;
    if !capabilities.supported {
        let _ = cancel_any_and_end_session(&app, EndReason::Disabled, false);
    }
    for label in CAPABILITIES_AUDIENCE {
        let _ = app.emit_to(
            EventTarget::webview_window(label),
            CAPABILITIES_EVENT,
            capabilities.clone(),
        );
    }
    if capabilities.supported {
        // Off this command's reply path: building the webview takes a while.
        let handle = app.clone();
        tauri::async_runtime::spawn(async move { prewarm(&handle).await });
    } else {
        retire_overlay(&app).await;
    }
    Ok(capabilities)
}

/// The windows whose entry points follow the switches.
const CAPABILITIES_AUDIENCE: [&str; 2] = [MAIN_LABEL, SELECTION_TOOLBAR_LABEL];

/// Open the picker. Returns the session id once the overlay is on its way;
/// the frozen display appears when the overlay has decoded it.
#[tauri::command]
pub async fn region_picker_start(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    toolbar: State<'_, SelectionToolbarState>,
    source: PickSource,
) -> Result<String, PickError> {
    let requested_at = Instant::now();
    if !start_allowed(window.label(), source) {
        return Err(PickError::Forbidden);
    }
    let _start = state.start_lock.lock().await;
    // A queued start after disable cannot claim the prior session's release
    // while the overlay is still swallowing its final pointer event.
    if state.release.lock().is_some() && !state.picker.capabilities().rollout.enabled {
        notify_refused(&app, source, &PickError::Disabled);
        return Err(PickError::Disabled);
    }
    // An overlay still waiting for the last session's pointer release is let
    // go now, or the new session's reveal would race its hide.
    release_overlay_holding_start_lock(&app, None);
    let epoch = cognia_companion_security::host_identity::account_binding_epoch();
    // Sample UI/system state OUTSIDE `lifecycle_lock` so we never block on the
    // AppKit/Win32 main thread while holding a mutex taken by teardown (#23).
    let previous_foreground = foreground_window();
    let monitors = monitor_signature(&app);
    let baseline_memory = HostMemorySampler::new().sample();
    let (ticket, had_pending_release) = {
        let _lifecycle = state.lifecycle_lock.lock();
        // If a prior session cancelled between `release_overlay_holding_start_lock`
        // and here, carry forward its `hid_main` / foreground restore so `main`
        // can never stay permanently hidden (#23).
        let carried = state.release.lock().take();
        let ticket = match state.picker.begin(source, epoch) {
            Ok(ticket) => ticket,
            Err(error) => {
                if let Some(prev) = carried {
                    *state.release.lock() = Some(prev);
                }
                notify_refused(&app, source, &error);
                return Err(error);
            }
        };
        log::info!(
            "region picker: session start platform={} source={source:?}",
            std::env::consts::OS,
        );
        // Pure in-memory hold under `lifecycle_lock`; native toolbar dismiss
        // runs immediately after the lock drops (#23).
        toolbar.hold_for_region_pick(&ticket.session_id);
        // Prefer the carried foreground window from a cancelled prior session
        // over `previous_foreground` (which may have sampled the prior overlay) (#23).
        let restore = Restore {
            hid_main: carried.as_ref().is_some_and(|prev| prev.restore.hid_main),
            previous_foreground: carried
                .as_ref()
                .and_then(|prev| prev.restore.previous_foreground)
                .or(previous_foreground),
        };
        let mut metrics = SessionMetrics::default();
        if let Some(bytes) = baseline_memory {
            metrics.host_memory(bytes);
        }
        *state.live.lock() = Some(LiveSession {
            ticket: ticket.clone(),
            view: None,
            view_since: Instant::now(),
            revealed_generation: None,
            revealed_at: None,
            seen_focused: false,
            panel_generation: crate::pet_window::begin_overlay_panel_open(PANEL_ROLE),
            restore,
            monitors,
            started_at: requested_at,
            follow_requested_at: None,
            metrics,
        });
        (ticket, carried.is_some())
    };
    // Perform all native window operations OUTSIDE `lifecycle_lock` (#23).
    toolbar.dismiss_for_region_pick(&app);
    if had_pending_release {
        if let Some(overlay) = app.get_webview_window(REGION_PICKER_LABEL) {
            let _ = crate::pet_window::set_overlay_panel_key(&overlay, false, None, None);
            let _ = overlay.hide();
        }
    }
    if matches!(source, PickSource::Composer | PickSource::WindowArea) {
        let still_live = state
            .live
            .lock()
            .as_ref()
            .is_some_and(|s| s.ticket.session_id == ticket.session_id);
        if still_live {
            if let Some(main) = app.get_webview_window(MAIN_LABEL) {
                if main.is_visible().unwrap_or(false) && main.hide().is_ok() {
                    // Reconcile under `lifecycle_lock` so a cancellation that
                    // raced `main.hide()` still restores `main` instead of
                    // leaving it permanently hidden (#23).
                    let restore_now = {
                        let _lifecycle = state.lifecycle_lock.lock();
                        if let Some(session) = state
                            .live
                            .lock()
                            .as_mut()
                            .filter(|s| s.ticket.session_id == ticket.session_id)
                        {
                            session.restore.hid_main = true;
                            false
                        } else if let Some(pending) = state
                            .release
                            .lock()
                            .as_mut()
                            .filter(|p| p.session_id == ticket.session_id)
                        {
                            pending.restore.hid_main = true;
                            false
                        } else {
                            true
                        }
                    };
                    if restore_now {
                        crate::window_utils::bring_main_window_to_front(&app);
                    }
                }
            }
        }
    }
    let settle_from = Instant::now();
    tokio::time::sleep(HIDE_SETTLE.saturating_sub(settle_from.elapsed())).await;

    if state.picker.uses_system_portal() {
        spawn_watchdog(&app, ticket.session_id.clone());
        let app_handle = app.clone();
        let picker = Arc::clone(&state.picker);
        let portal_ticket = ticket.clone();
        tauri::async_runtime::spawn(async move {
            let session_id = portal_ticket.session_id.clone();
            let started = Instant::now();
            match picker.capture_portal(&portal_ticket).await {
                Ok(PortalOutcome::Completed(meta)) => {
                    let meta = *meta;
                    let state = app_handle.state::<RegionPickerState>();
                    if let Some(session) = state
                        .live
                        .lock()
                        .as_mut()
                        .filter(|session| session.ticket.session_id == session_id)
                    {
                        session.metrics.confirmed(started.elapsed());
                    }
                    end_session(&app_handle, &session_id, EndReason::Completed, None);
                    let _ = app_handle.emit_to(
                        EventTarget::webview_window(MAIN_LABEL),
                        RESULT_EVENT,
                        ResultNotice {
                            result_id: meta.result_id,
                            source: meta.source,
                        },
                    );
                }
                Ok(PortalOutcome::Cancelled) => {
                    cancel_and_end_session(
                        &app_handle,
                        &session_id,
                        EndReason::Cancelled,
                        None,
                        false,
                    );
                }
                Err(PickError::Stale) => {}
                Err(error) => {
                    cancel_and_end_session(
                        &app_handle,
                        &session_id,
                        EndReason::Failed,
                        Some(error),
                        false,
                    );
                }
            }
        });
        return Ok(ticket.session_id);
    }

    let picker = Arc::clone(&state.picker);
    let freeze_ticket = ticket.clone();
    let freeze_started = Instant::now();
    let frozen = tauri::async_runtime::spawn_blocking(move || picker.freeze(&freeze_ticket))
        .await
        .map_err(|error| PickError::capture_failed(format!("freeze task: {error}")))
        .and_then(|result| result);
    let freeze_took = freeze_started.elapsed();
    let view = match frozen {
        Ok(view) => view,
        Err(error) => {
            cancel_and_end_session(
                &app,
                &ticket.session_id,
                EndReason::Failed,
                Some(error.clone()),
                false,
            );
            return Err(error);
        }
    };

    // Disable can cancel while the blocking freeze returns. Do not build a
    // cold overlay just to remove it as soon as this start drops its lock.
    if state
        .live
        .lock()
        .as_ref()
        .is_none_or(|session| session.ticket.session_id != ticket.session_id)
    {
        return Err(PickError::Stale);
    }
    let prepared = (|| {
        let overlay = ensure_overlay(&app)?;
        place_overlay(&overlay, &view)?;
        Ok::<_, String>(overlay)
    })();
    if let Err(message) = prepared {
        let error = PickError::capture_failed(message);
        cancel_and_end_session(
            &app,
            &ticket.session_id,
            EndReason::Failed,
            Some(error.clone()),
            false,
        );
        return Err(error);
    }
    {
        let mut live = state.live.lock();
        match live.as_mut() {
            Some(session) if session.ticket.session_id == ticket.session_id => {
                session.metrics.froze(
                    freeze_took,
                    view.display.pixel_width,
                    view.display.pixel_height,
                );
                session.view = Some(view.clone());
                session.view_since = Instant::now();
            }
            // Ended while freezing (kill switch, account switch).
            _ => return Err(PickError::Stale),
        }
    }
    let _ = app.emit_to(
        EventTarget::webview_window(REGION_PICKER_LABEL),
        SESSION_EVENT,
        view,
    );
    spawn_watchdog(&app, ticket.session_id.clone());
    Ok(ticket.session_id)
}

/// The overlay's catch-up read: the live session's current view, if any.
#[tauri::command]
pub fn region_picker_session(
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
) -> Result<Option<SessionView>, PickError> {
    require_label(window.label(), REGION_PICKER_LABEL)?;
    Ok(state
        .live
        .lock()
        .as_ref()
        .and_then(|session| session.view.clone()))
}

/// The frozen frame of the current view, as raw bytes (`frame_mime`).
#[tauri::command]
pub fn region_picker_frame(
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    session_id: String,
    display_generation: u64,
) -> Result<tauri::ipc::Response, PickError> {
    require_label(window.label(), REGION_PICKER_LABEL)?;
    let current = state
        .live
        .lock()
        .as_ref()
        .and_then(|session| session.view.as_ref())
        .map(|view| (view.session_id.clone(), view.display_generation));
    if current != Some((session_id.clone(), display_generation)) {
        return Err(PickError::Stale);
    }
    let (bytes, _mime) = state.picker.frame(&session_id)?;
    if let Some(session) = state
        .live
        .lock()
        .as_mut()
        .filter(|session| session.ticket.session_id == session_id)
    {
        session.metrics.overlay_frame(bytes.len());
    }
    Ok(tauri::ipc::Response::new(bytes.as_ref().clone()))
}

/// The overlay has decoded the frame for `display_generation`: put the
/// window over that display and show it with the keyboard.
#[tauri::command]
pub fn region_picker_overlay_ready(
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    session_id: String,
    display_generation: u64,
) -> Result<(), PickError> {
    require_label(window.label(), REGION_PICKER_LABEL)?;
    let (view, panel_generation) = {
        let live = state.live.lock();
        let session = live
            .as_ref()
            .filter(|session| session.ticket.session_id == session_id)
            .ok_or(PickError::Stale)?;
        let view = session
            .view
            .clone()
            .filter(|view| view.display_generation == display_generation)
            .ok_or(PickError::Stale)?;
        (view, session.panel_generation)
    };
    place_overlay(&window, &view).map_err(PickError::capture_failed)?;
    crate::pet_window::reveal_overlay_panel(&window, PANEL_ROLE, true, panel_generation)
        .map_err(PickError::capture_failed)?;
    if let Some(session) = state
        .live
        .lock()
        .as_mut()
        .filter(|session| session.ticket.session_id == session_id)
    {
        let now = Instant::now();
        if session.revealed_generation.is_none() {
            session
                .metrics
                .revealed_first(now.saturating_duration_since(session.started_at));
        } else if let Some(asked) = session.follow_requested_at.take() {
            session
                .metrics
                .follow_revealed(now.saturating_duration_since(asked));
        }
        session.revealed_generation = Some(display_generation);
        session.revealed_at = Some(now);
    }
    Ok(())
}

/// What is under the pointer, in the overlay's CSS pixels.
#[tauri::command]
pub async fn region_picker_hit_test(
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    session_id: String,
    display_generation: u64,
    seq: u64,
    x: f64,
    y: f64,
) -> Result<HoverReply, PickError> {
    require_label(window.label(), REGION_PICKER_LABEL)?;
    if !x.is_finite() || !y.is_finite() {
        return Ok(HoverReply::None {
            seq,
            display_generation,
        });
    }
    let asked = Instant::now();
    let reply = state
        .picker
        .hover(&session_id, display_generation, seq, CssPoint { x, y })
        .await;
    let outcome = match &reply {
        HoverReply::Element { .. } => HoverOutcome::Element,
        HoverReply::Window { .. } => HoverOutcome::Window,
        HoverReply::None { .. } => HoverOutcome::Nothing,
        HoverReply::Superseded { .. } | HoverReply::Stale { .. } => HoverOutcome::Dropped,
    };
    if let Some(session) = state
        .live
        .lock()
        .as_mut()
        .filter(|session| session.ticket.session_id == session_id)
    {
        session.metrics.hovered(outcome, asked.elapsed());
    }
    Ok(reply)
}

/// The pointer left the overlay before a press: freeze the display it is on
/// now, if that is another one. The overlay then loads the new frame and
/// calls `region_picker_overlay_ready`, which moves the window.
#[tauri::command]
pub async fn region_picker_follow_cursor(
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    session_id: String,
) -> Result<Option<SessionView>, PickError> {
    require_label(window.label(), REGION_PICKER_LABEL)?;
    let asked = Instant::now();
    let picker = Arc::clone(&state.picker);
    let id = session_id.clone();
    let view = tauri::async_runtime::spawn_blocking(move || picker.follow_cursor(&id))
        .await
        .map_err(|error| PickError::capture_failed(format!("freeze task: {error}")))??;
    if let Some(view) = &view {
        let mut live = state.live.lock();
        let session = live
            .as_mut()
            .filter(|session| session.ticket.session_id == session_id)
            .ok_or(PickError::Stale)?;
        session
            .metrics
            .frozen(view.display.pixel_width, view.display.pixel_height);
        session.follow_requested_at = Some(asked);
        session.view = Some(view.clone());
        session.view_since = Instant::now();
    }
    Ok(view)
}

/// Confirm the selection. On success the session is over and `main` is told
/// where the result is, or what area was framed; a recoverable refusal leaves the overlay up.
#[tauri::command]
pub async fn region_picker_confirm(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    request: ConfirmRequest,
) -> Result<(), PickError> {
    require_label(window.label(), REGION_PICKER_LABEL)?;
    let _transition = state.start_lock.lock().await;
    let session_id = request.session_id.clone();
    let epoch = cognia_companion_security::host_identity::account_binding_epoch();
    let asked = Instant::now();
    let confirmed = state.picker.confirm(request, epoch).await;
    if let Some(session) = state
        .live
        .lock()
        .as_mut()
        .filter(|session| session.ticket.session_id == session_id)
    {
        session.metrics.confirmed(asked.elapsed());
    }
    match confirmed {
        Ok(picked) => {
            end_session(&app, &session_id, EndReason::Completed, None);
            let main = EventTarget::webview_window(MAIN_LABEL);
            let _ = match picked {
                Picked::Image(meta) => app.emit_to(
                    main,
                    RESULT_EVENT,
                    ResultNotice {
                        result_id: meta.result_id,
                        source: meta.source,
                    },
                ),
                Picked::Area(pick) => app.emit_to(main, AREA_EVENT, pick),
            };
            Ok(())
        }
        Err(error) if error.keeps_session() => Err(error),
        Err(error) => {
            end_session(&app, &session_id, EndReason::Failed, Some(error.clone()));
            Err(error)
        }
    }
}

/// End a session. Idempotent: an id that already ended succeeds.
/// Async so it runs off the UI main thread (#23).
#[tauri::command]
pub async fn region_picker_cancel(
    app: AppHandle,
    window: WebviewWindow,
    session_id: String,
) -> Result<(), PickError> {
    if !cancel_allowed(window.label()) {
        return Err(PickError::Forbidden);
    }
    // Whether or not the picker still had it, the shell lets go of the id:
    // `cancel_and_end_session` is a no-op for an id that is not the live one.
    let _ = cancel_and_end_session(&app, &session_id, EndReason::Cancelled, None, false);
    Ok(())
}

/// The overlay is done with the pointer after an end notice: hide it now.
/// Async so it serializes on `start_lock` off the UI main thread (#23).
#[tauri::command]
pub async fn region_picker_release(
    app: AppHandle,
    window: WebviewWindow,
    session_id: String,
) -> Result<(), PickError> {
    require_label(window.label(), REGION_PICKER_LABEL)?;
    release_overlay(&app, &session_id).await;
    Ok(())
}

/// Results `main` has not taken, oldest first (its catch-up read on mount).
#[tauri::command]
pub fn region_picker_pending_results(
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
) -> Result<Vec<ResultMeta>, PickError> {
    require_label(window.label(), MAIN_LABEL)?;
    let epoch = cognia_companion_security::host_identity::account_binding_epoch();
    Ok(state.picker.pending_results(epoch))
}

/// A result's metadata, without taking it.
#[tauri::command]
pub fn region_picker_result(
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    result_id: String,
) -> Result<ResultMeta, PickError> {
    require_label(window.label(), MAIN_LABEL)?;
    let epoch = cognia_companion_security::host_identity::account_binding_epoch();
    state.picker.result_meta(&result_id, epoch)
}

/// Take a result's image bytes. Once: the result is gone afterwards.
#[tauri::command]
pub fn region_picker_take_result(
    window: WebviewWindow,
    state: State<'_, RegionPickerState>,
    result_id: String,
) -> Result<tauri::ipc::Response, PickError> {
    require_label(window.label(), MAIN_LABEL)?;
    let epoch = cognia_companion_security::host_identity::account_binding_epoch();
    let image = state.picker.take_image(&result_id, epoch)?;
    Ok(tauri::ipc::Response::new(image.bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn queued_prewarm_rechecks_the_switch_after_an_in_flight_start_or_disable() {
        let start_lock = tokio::sync::Mutex::new(());
        let in_flight = start_lock.lock().await;
        let enabled = std::cell::Cell::new(true);
        let prewarm = prewarm_if_enabled(
            &start_lock,
            || enabled.get(),
            false,
            || panic!("stale prewarm recreated the disabled picker"),
        );
        tokio::join!(
            biased;
            prewarm,
            async {
                enabled.set(false);
                drop(in_flight);
            }
        );
    }

    #[tokio::test]
    async fn reenable_waits_for_label_removal_and_never_builds_for_the_system_portal() {
        let start_lock = tokio::sync::Mutex::new(());
        let in_flight = start_lock.lock().await;
        let pending = Mutex::new(None);
        let started = std::cell::Cell::new(false);
        let removed = std::cell::Cell::new(false);
        let built = std::cell::Cell::new(false);
        let retire = async {
            let _closing = retirement_guard(&start_lock, &pending, || panic!("no session")).await;
            assert!(started.get(), "removal overtook a concurrent start");
            tokio::task::yield_now().await;
            removed.set(true);
        };
        let prewarm = prewarm_if_enabled(
            &start_lock,
            || true,
            false,
            || {
                assert!(removed.get(), "reused a closing overlay");
                assert!(
                    start_lock.try_lock().is_err(),
                    "disable can overtake a build"
                );
                built.set(true);
                Ok(())
            },
        );
        tokio::join!(
            biased;
            retire,
            prewarm,
            async {
                started.set(true);
                drop(in_flight);
            }
        );
        assert!(built.get());
        prewarm_if_enabled(
            &start_lock,
            || true,
            true,
            || panic!("portal built an overlay"),
        )
        .await;
    }

    #[tokio::test]
    async fn disable_waits_only_for_the_matching_sessions_pointer_release() {
        let start_lock = tokio::sync::Mutex::new(());
        let pending = Mutex::new(Some(PendingRelease {
            session_id: "new".into(),
            restore: Restore {
                hid_main: true,
                previous_foreground: None,
            },
            pointer_released: Arc::new(tokio::sync::Notify::new()),
        }));
        assert!(release_signal(&pending, Some("old")).is_none());
        let hidden = retirement_guard(&start_lock, &pending, || false);
        drop(tokio::time::timeout(Duration::ZERO, hidden).await.unwrap());
        release_signal(&pending, Some("new")).unwrap().notify_one();
        // A release that arrived before disable started waiting still counts.
        let visible = retirement_guard(&start_lock, &pending, || true);
        drop(tokio::time::timeout(Duration::ZERO, visible).await.unwrap());
        let released = std::cell::Cell::new(false);
        tokio::join!(
            biased;
            async {
                let _transition = retirement_guard(&start_lock, &pending, || true).await;
                assert!(released.get());
            },
            async {
                assert!(start_lock.try_lock().is_err());
                released.set(true);
                release_signal(&pending, Some("new")).unwrap().notify_one();
            }
        );
        assert!(pending.lock().take().unwrap().restore.hid_main);
        assert!(release_signal(&pending, None).is_none());
    }

    #[test]
    fn each_entry_point_starts_only_from_its_own_window() {
        assert!(start_allowed(
            SELECTION_TOOLBAR_LABEL,
            PickSource::SelectionToolbar
        ));
        assert!(start_allowed(MAIN_LABEL, PickSource::Composer));
        assert!(start_allowed(MAIN_LABEL, PickSource::Shortcut));
        assert!(start_allowed(MAIN_LABEL, PickSource::WindowArea));
        assert!(!start_allowed(
            SELECTION_TOOLBAR_LABEL,
            PickSource::WindowArea
        ));
        assert!(!start_allowed(MAIN_LABEL, PickSource::SelectionToolbar));
        assert!(!start_allowed(
            SELECTION_TOOLBAR_LABEL,
            PickSource::Composer
        ));
        assert!(!start_allowed(REGION_PICKER_LABEL, PickSource::Shortcut));
        assert!(!start_allowed("pet", PickSource::Shortcut));
    }

    #[test]
    fn only_main_and_the_overlay_may_cancel() {
        assert!(cancel_allowed(MAIN_LABEL));
        assert!(cancel_allowed(REGION_PICKER_LABEL));
        assert!(!cancel_allowed(SELECTION_TOOLBAR_LABEL));
        assert!(!cancel_allowed("pet"));
        assert!(!cancel_allowed("tray-panel"));
    }

    /// The overlay's ACL. Not covered by the generated all-commands grant,
    /// which hangs off the `main`-scoped `default` capability.
    const OVERLAY_PERMISSION_TOML: &str =
        include_str!("../../permissions/region-picker-app-commands.toml");
    const OVERLAY_CAPABILITY_JSON: &str = include_str!("../../capabilities/region-picker.json");
    /// The renderer's own list of what the overlay invokes, read rather than
    /// re-typed so the two cannot drift apart unnoticed.
    const BRIDGE_TS: &str = include_str!("../../../lib/tauri/region-picker.ts");

    fn commands_in_object(name: &str) -> Vec<String> {
        let start = BRIDGE_TS
            .find(&format!("export const {name} = {{"))
            .unwrap_or_else(|| panic!("{name} moved or was renamed in lib/tauri/region-picker.ts"));
        let body = &BRIDGE_TS[start..];
        let end = body
            .find("} as const")
            .expect("command table is not `as const`");
        let mut commands: Vec<String> = body[..end]
            .lines()
            .filter_map(|line| {
                let value = line.split_once(':')?.1.trim().trim_end_matches(',');
                Some(value.strip_prefix('"')?.strip_suffix('"')?.to_string())
            })
            .collect();
        commands.sort();
        assert!(!commands.is_empty(), "parsed no commands out of {name}");
        commands
    }

    /// The quoted lines of a permission file are exactly its
    /// `commands.allow` entries (the toolbar's ACL test reads it the same way).
    fn granted(toml_source: &str) -> Vec<String> {
        let mut commands: Vec<String> = toml_source
            .lines()
            .filter_map(|line| {
                let trimmed = line.trim().trim_end_matches(',');
                trimmed
                    .strip_prefix('"')?
                    .strip_suffix('"')
                    .map(str::to_string)
            })
            .collect();
        commands.sort();
        assert!(
            !commands.is_empty(),
            "parsed no commands out of the permission file"
        );
        commands
    }

    #[test]
    fn the_overlay_is_granted_exactly_what_it_invokes() {
        assert_eq!(
            granted(OVERLAY_PERMISSION_TOML),
            commands_in_object("OVERLAY_COMMANDS"),
            "permissions/region-picker-app-commands.toml and OVERLAY_COMMANDS in \
             lib/tauri/region-picker.ts have diverged"
        );
        assert!(OVERLAY_CAPABILITY_JSON.contains("\"windows\": [\"region-picker\"]"));
        assert!(OVERLAY_CAPABILITY_JSON.contains("allow-region-picker-app-commands"));
    }

    #[test]
    fn the_overlay_cannot_start_sessions_or_read_results() {
        let overlay = granted(OVERLAY_PERMISSION_TOML);
        for forbidden in [
            "region_picker_start",
            "region_picker_pending_results",
            "region_picker_result",
            "region_picker_take_result",
            "region_picker_set_preferences",
        ] {
            assert!(!overlay.contains(&forbidden.to_string()), "{forbidden}");
        }
    }

    #[test]
    fn the_toolbar_may_start_but_not_cancel_or_read_results() {
        let toolbar = granted(include_str!(
            "../../permissions/selection-toolbar-app-commands.toml"
        ));
        assert!(toolbar.contains(&"region_picker_start".to_string()));
        assert!(toolbar.contains(&"region_picker_capabilities".to_string()));
        for forbidden in [
            "region_picker_cancel",
            "region_picker_take_result",
            "region_picker_frame",
            "region_picker_set_preferences",
        ] {
            assert!(!toolbar.contains(&forbidden.to_string()), "{forbidden}");
        }
    }

    #[test]
    fn the_switches_are_set_from_main_and_heard_where_entry_points_live() {
        assert_eq!(require_label(MAIN_LABEL, MAIN_LABEL), Ok(()));
        assert_eq!(
            require_label(SELECTION_TOOLBAR_LABEL, MAIN_LABEL),
            Err(PickError::Forbidden)
        );
        assert_eq!(CAPABILITIES_AUDIENCE, [MAIN_LABEL, SELECTION_TOOLBAR_LABEL]);
        assert_eq!(
            serde_json::to_value(EndReason::Disabled).unwrap(),
            serde_json::json!("disabled")
        );
    }

    #[test]
    fn overlay_and_result_commands_check_the_exact_label() {
        assert_eq!(
            require_label(REGION_PICKER_LABEL, REGION_PICKER_LABEL),
            Ok(())
        );
        assert_eq!(
            require_label(MAIN_LABEL, REGION_PICKER_LABEL),
            Err(PickError::Forbidden)
        );
        assert_eq!(
            require_label(REGION_PICKER_LABEL, MAIN_LABEL),
            Err(PickError::Forbidden)
        );
    }

    #[test]
    fn blur_ends_the_session_only_after_focus_was_seen_and_the_grace_passed() {
        let revealed = Instant::now();
        let later = revealed + BLUR_GRACE;
        assert!(blur_ends_session(Some(revealed), true, false, later));
        // Still focused, never focused, not revealed yet, or within the grace.
        assert!(!blur_ends_session(Some(revealed), true, true, later));
        assert!(!blur_ends_session(Some(revealed), false, false, later));
        assert!(!blur_ends_session(None, true, false, later));
        assert!(!blur_ends_session(
            Some(revealed),
            true,
            false,
            revealed + BLUR_GRACE / 2
        ));
    }

    #[test]
    fn a_view_never_revealed_in_time_is_overdue() {
        let since = Instant::now();
        let late = since + READY_TIMEOUT;
        assert!(ready_overdue(Some(1), None, since, late));
        assert!(ready_overdue(Some(2), Some(1), since, late));
        assert!(!ready_overdue(Some(1), Some(1), since, late));
        assert!(!ready_overdue(None, None, since, late));
        assert!(!ready_overdue(
            Some(1),
            None,
            since,
            since + READY_TIMEOUT / 2
        ));
    }

    #[test]
    fn end_notices_serialize_with_the_error_code() {
        let notice = EndedNotice {
            session_id: None,
            source: PickSource::Composer,
            reason: EndReason::Failed,
            error: Some(PickError::PermissionRequired {
                permission: crate::automation::region_pick::PickPermission::ScreenRecording,
            }),
        };
        let json = serde_json::to_value(&notice).unwrap();
        assert_eq!(json["reason"], "failed");
        assert_eq!(json["source"], "composer");
        assert_eq!(json["error"]["code"], "permissionRequired");
        assert_eq!(json["error"]["permission"], "screenRecording");
        assert_eq!(
            error_code(&PickError::TargetChanged),
            "targetChanged".to_string()
        );
        assert_eq!(
            serde_json::to_value(EndReason::FocusLost).unwrap(),
            serde_json::json!("focusLost")
        );
    }
}

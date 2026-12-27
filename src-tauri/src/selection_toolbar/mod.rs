//! System-wide text-selection toolbar.
//!
//! The coordinator is intentionally native: it observes passive OS input,
//! reads AX/UIA selections on the automation worker, and owns the transient
//! overlay window even while the main Cognia webview is hidden in the tray.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalSize, Manager, Runtime, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_clipboard_manager::ClipboardExt;

use crate::automation::backend::SelectionPreflight;
use crate::automation::commands::AutomationState;
use crate::automation::input_monitor::{
    InputButton, InputEvent, InputModifiers, InputSubscription,
};
use crate::automation::platform::shared::credential_window;
use crate::automation::platform::shared::desktop_space::{self, DesktopMonitor};
use crate::automation::platform::shared::screenshot::capture_text_region;
use crate::automation::region_pick::list_visible_windows_in;
use crate::automation::selection::gestures::{
    exceeds_auto_raise_limit, is_bare_navigation_key, is_escape_key, is_modifier_key,
    is_selection_navigation_key, pointer_position, resolve_trigger, settle_decision, ClickIntent,
    GestureTracker, PressRecord, SelectionTrigger, SettleAction,
};
use crate::automation::selection::ocr::{
    ocr_fallback_allowed, pad_rect, rect_contained_in, resolve_unoccluded_ocr_region,
    OCR_REGION_PAD,
};
pub use crate::automation::selection::placement::ToolbarPlacement;
use crate::automation::selection::placement::{
    point_in_any_rect, point_in_window_rect, position_on_monitors, selection_placement_anchor,
};
use crate::automation::selection::source::{
    is_own_process, CaptureFailure, SelectionSource, SourceRules,
};
use crate::automation::selection::{
    build_text_selection, snapshot_matches_source, trim_source_url, TextSelectionSnapshot,
};
use crate::automation::selection_events::{self, SelectionSignalKind, SelectionSubscription};
use crate::automation::types::Rect;
use crate::automation::worker::{AutomationHandle, SelectionEventSubscription};
use crate::shortcuts::registry::FailedShortcutDto;

mod capture;
mod keys;
mod window;

use capture::*;
pub use keys::dispatch_shortcut;
use keys::*;
use window::*;
pub(crate) use window::{desktop_monitors, place_window};

pub const SELECTION_TOOLBAR_LABEL: &str = "selection-toolbar";
pub const SELECTION_CANDIDATE_EVENT: &str = "selection://candidate";
pub const SELECTION_DISMISS_EVENT: &str = "selection://dismiss";
pub const SELECTION_STAGE_EVENT: &str = "selection://stage";
/// Rust → toolbar renderer: a bound global chord fired while a candidate is
/// live. Carries the shortcut id so the renderer can run the same code path a
/// click would.
pub const SELECTION_SHORTCUT_EVENT: &str = "selection://shortcut";
/// Rust → toolbar renderer: Escape was pressed while the toolbar owned focus.
/// Lets an open sub-panel close itself before Escape means "dismiss the whole
/// toolbar", which is what every other layered popover does.
pub const SELECTION_ESCAPE_EVENT: &str = "selection://escape";
/// Rust → main renderer: a chord or a clipboard capture had nothing to show.
/// Never sent for a selection the toolbar noticed on its own.
pub const SELECTION_CAPTURE_FAILED_EVENT: &str = "selection://capture-failed";

/// Whether the automation backend of this platform can read a selection from
/// another application. The Linux one cannot.
const SELECTION_SUPPORTED: bool = cfg!(any(target_os = "macos", target_os = "windows"));

/// Placeholder size the window is created with. The renderer measures the
/// capsule on mount and calls `selection_toolbar_resize` before revealing the
/// window, so this size is never on screen — it only has to be non-zero.
const MIN_TOOLBAR_WIDTH: f64 = 160.0;
const MIN_TOOLBAR_HEIGHT: f64 = 48.0;
const IDLE_DISMISS_MS: u64 = 10_000;
/// How often the idle watchdog re-checks the deadline. Coarse on purpose: the
/// deadline is 10s and the only thing this granularity costs is up to half a
/// second of extra dwell after the pointer leaves.
const IDLE_TICK_MS: u64 = 500;
/// Grace period between emitting a non-interrupting dismiss and actually
/// hiding the native window, so the renderer's exit animation is on screen.
/// Must stay >= the renderer's exit duration.
const EXIT_ANIMATION_MS: u64 = 160;
/// How long a stray key press waits for an action chord to claim it before it
/// counts as "the user has moved on". Long enough to cover the gap between the
/// HID tap and the global-shortcut handler, short enough that dismissing on a
/// real keystroke still feels immediate.
const SHORTCUT_CLAIM_GRACE_MS: u64 = 180;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SelectionToolbarMode {
    Off,
    #[default]
    Automatic,
    Manual,
}

/// Debounce state for observer-driven selections.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct SettleState {
    deadline_ms: Option<i64>,
    /// Capture generation active when the timer was armed. Any dismissal
    /// (Escape, scroll, click-away) or manual capture bumps `capture_generation`,
    /// automatically disarming stale observer timers (#20).
    armed_generation: Option<u64>,
}

impl SettleState {
    fn arm(&mut self, deadline_ms: i64, capture_generation: u64) {
        self.deadline_ms = Some(deadline_ms);
        self.armed_generation = Some(capture_generation);
    }

    fn clear(&mut self) {
        self.deadline_ms = None;
        self.armed_generation = None;
    }

    fn is_armed(&self) -> bool {
        self.deadline_ms.is_some()
    }

    fn matches_generation(&self, capture_generation: u64) -> bool {
        self.armed_generation == Some(capture_generation)
    }
}

/// Action shortcuts, bound while the feature is running and released when it
/// stops. Deliberately *not* in `shortcuts::registry::seed_builtins` — that
/// binds unconditionally at startup, which would squat six global chords even
/// for users who never enable the selection toolbar.
///
/// Same `alt+shift+…` family as the pre-existing
/// `selection.captureClipboard = alt+shift+c`.
pub const SELECTION_ACTION_SHORTCUTS: &[(&str, &str)] = &[
    ("selection.copy", "alt+shift+1"),
    ("selection.explain", "alt+shift+2"),
    ("selection.translate", "alt+shift+3"),
    ("selection.ask", "alt+shift+4"),
    ("selection.remember", "alt+shift+5"),
    ("selection.speak", "alt+shift+6"),
];
pub const SELECTION_SHORTCUT_DEFAULTS: &[(&str, &str)] = &[
    ("selection.showToolbar", "alt+shift+space"),
    ("selection.captureClipboard", "alt+shift+c"),
    ("selection.copy", "alt+shift+1"),
    ("selection.explain", "alt+shift+2"),
    ("selection.translate", "alt+shift+3"),
    ("selection.ask", "alt+shift+4"),
    ("selection.remember", "alt+shift+5"),
    ("selection.speak", "alt+shift+6"),
];
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SelectionOrigin {
    Accessibility,
    Clipboard,
    /// Read off the screen with OCR because the accessibility API exposed no
    /// text (images, PDF viewers, Java apps, remote desktops).
    ///
    /// A distinct variant rather than a sibling boolean because it is a
    /// different *trust level*, and it travels: this text may be handed to a
    /// model or written into long-term memory, and both of those want to say
    /// so. Recognition errors are ordinary here in a way they never are for a
    /// selection the user made in a real text control.
    Ocr,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SelectionReplaceCapability {
    None,
    Paste,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionToolbarGeometry {
    pub placement: ToolbarPlacement,
}

/// Why the toolbar is going away. The renderer animates the exit for `Idle` and
/// `Completed`, but an `Interrupted` dismiss means the user is already doing
/// something else — lingering there for 160ms would cover whatever they just
/// clicked, so that one hides synchronously.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DismissReason {
    Interrupted,
    Idle,
    Completed,
}

impl DismissReason {
    fn is_animated(self) -> bool {
        !matches!(self, DismissReason::Interrupted)
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct DismissPayload {
    reason: DismissReason,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSelectionCandidate {
    pub id: String,
    pub text: String,
    pub source_app: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_title: Option<String>,
    pub origin: SelectionOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor_rect: Option<Rect>,
    pub captured_at: i64,
    pub truncated: bool,
    /// AX subrole of the source element (`AXSecureTextField`, `AXTextArea`, …).
    /// The renderer uses it to withhold actions, never to display anything.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_subrole: Option<String>,
    /// Page URL when the source application exposes one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    pub editable: bool,
    pub replace_capability: SelectionReplaceCapability,
    /// Native-only identity of the capture source.
    #[serde(skip)]
    pub source_pid: Option<u32>,
    /// Set for text that did not come from the application in front.
    #[serde(skip)]
    invoked_from: Option<InvokedFrom>,
    #[serde(skip)]
    account_epoch: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activation_shortcut: Option<String>,
}

/// Where the user was when they asked for text that came from elsewhere. Only
/// the exclusion check reads it.
#[derive(Debug, Clone, Default)]
struct InvokedFrom {
    app: Option<String>,
    url: Option<String>,
}

fn candidate_has_current_account(candidate: &ExternalSelectionCandidate) -> bool {
    candidate.account_epoch == cognia_companion_security::host_identity::account_binding_epoch()
}

impl ExternalSelectionCandidate {
    fn from_snapshot(snapshot: TextSelectionSnapshot, origin: SelectionOrigin) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            text: snapshot.text,
            source_app: snapshot.source_app,
            source_title: snapshot.source_title,
            origin,
            anchor_rect: snapshot.anchor_rect,
            captured_at: chrono::Utc::now().timestamp_millis(),
            truncated: snapshot.truncated,
            source_subrole: None,
            source_url: None,
            editable: false,
            replace_capability: SelectionReplaceCapability::None,
            source_pid: None,
            invoked_from: None,
            account_epoch: 0,
            activation_shortcut: None,
        }
    }

    /// Attach what the element hit-test learned about where the text came
    /// from. Separate from `from_snapshot` because the OCR path has no element
    /// to inspect — it only has pixels.
    fn with_source_element(
        mut self,
        subrole: Option<String>,
        url: Option<String>,
        source_title: Option<String>,
        editable: bool,
        source_pid: Option<u32>,
    ) -> Self {
        self.source_subrole = subrole;
        self.source_url = url;
        if self.source_title.is_none() {
            self.source_title = source_title;
        }
        self.editable = editable;
        self.source_pid = source_pid;
        self
    }
}

pub use crate::automation::selection::actions::SelectionToolbarAction;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SelectionToolbarStartArgs {
    #[serde(default)]
    pub mode: SelectionToolbarMode,
    #[serde(default)]
    pub disabled_apps: Vec<String>,
    #[serde(default)]
    pub disabled_sites: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SelectionProbeState {
    Ok,
    Missing,
    Unknown,
    NotApplicable,
}

/// Whether the platform tells Cognia about selections as they change.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SelectionEventsState {
    Ok,
    /// Only a mouse gesture or a chord finds a selection.
    Unavailable,
    /// The toolbar is not running.
    Off,
}

/// The last step that kept the toolbar from appearing.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum SelectionFailure {
    Capture { reason: CaptureFailure, at: i64 },
    Resize { reason: String, at: i64 },
    Reveal { reason: String, at: i64 },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum ActivationSource {
    Selection,
    Clipboard,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureFailedPayload {
    source: ActivationSource,
    reason: CaptureFailure,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionToolbarStatus {
    /// Whether this platform can read a selection from another application.
    pub supported: bool,
    /// Whether the monitor is alive, not merely whether it was started.
    pub running: bool,
    pub selection_events: SelectionEventsState,
    /// The toolbar is off but its hidden window is still being removed.
    pub cleanup_pending: bool,
    pub failed_shortcuts: Vec<FailedShortcutDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_source: Option<SelectionSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_failure: Option<SelectionFailure>,
    pub has_candidate: bool,
    pub mode: SelectionToolbarMode,
    pub accessibility: SelectionProbeState,
    pub input_monitoring: SelectionProbeState,
    pub screen_recording: SelectionProbeState,
    pub uia: SelectionProbeState,
    pub ocr_available: bool,
    pub shortcut_activation_active: bool,
    /// Whether this build carries selection replacement. See
    /// Settings reads it to label the
    /// per-action Direct Replace control inert instead of offering a switch
    /// that can never take effect.
    pub replace_available: bool,
}

struct ActiveSelectionMonitor {
    _subscription: InputSubscription,
    /// Dropping this unsubscribes from the in-process selection bus.
    _selection_subscription: SelectionSubscription,
    /// The automation-backend subscription, when the platform granted one.
    /// Released explicitly by `retire`: the monitor task is `abort`ed, so no
    /// async teardown inside it would ever run.
    event_subscription: Option<SelectionEventSubscription>,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl ActiveSelectionMonitor {
    /// Stop observing. Does not wait for the automation worker, which may be
    /// busy with an application that does not answer.
    fn retire(mut self, automation: &AutomationHandle) {
        self.task.abort();
        if let Some(subscription) = self.event_subscription.take() {
            automation.release_selection_events(subscription);
        }
    }
}

#[derive(Default)]
struct SelectionToolbarInner {
    active: Mutex<Option<ActiveSelectionMonitor>>,
    candidate: Mutex<Option<ExternalSelectionCandidate>>,
    lifecycle: tokio::sync::Mutex<()>,
    capture_generation: AtomicU64,
    capture_account_epoch: AtomicU64,
    pending_shortcut: Mutex<Option<String>>,
    action_result: Mutex<Option<(String, serde_json::Value)>>,
    control_messages: Mutex<VecDeque<SelectionControlMessage>>,
    rules: Mutex<SourceRules>,
    last_source: Mutex<Option<SelectionSource>>,
    last_failure: Mutex<Option<SelectionFailure>>,
    mode: Mutex<SelectionToolbarMode>,
    /// Attempts at a candidate that have not ended. See `Capture`.
    captures: AtomicUsize,
    /// The ones among them that the user asked for.
    explicit_captures: AtomicUsize,
    /// Whether the window may be visible. Set before it is shown and cleared
    /// only once it was hidden, so it never says "hidden" too early.
    on_screen: AtomicBool,
    generation: AtomicU64,
    /// Every *opaque* rect inside the window, in logical (CSS) pixels, as last
    /// reported by the renderer: the capsule, plus the language list while it
    /// is open. The window is deliberately larger than its content (see
    /// `SHADOW_PAD`) and that surplus is transparent — so hit-testing the whole
    /// window would make the shadow margin a dead zone that neither activates a
    /// button nor dismisses.
    ///
    /// A list rather than one rect because the content is not one box: the
    /// language list is a *sibling* of the capsule with a gap between them.
    /// Hit-testing their bounding box would put that gap — and the two corners
    /// beside the narrower of the pair — back inside the toolbar.
    hit_rects: Mutex<Vec<Rect>>,
    /// Set while the pointer is over the capsule, or while an action is
    /// pending / speech is playing. Freezes the idle countdown.
    keep_alive: AtomicBool,
    idle_deadline: Mutex<Option<Instant>>,
    /// Set while the renderer has a focus-taking sub-panel open (the language
    /// list). Escape then belongs to that panel, not to the whole toolbar.
    interactive: AtomicBool,
    /// Wall-clock ms of the last action chord `dispatch_shortcut` accepted.
    ///
    /// The input tap is listen-only and reports no modifier state, so the `3`
    /// of `⌥⇧3` is indistinguishable from a `3` typed into another app. A key
    /// press therefore does not dismiss on sight — it waits
    /// `SHORTCUT_CLAIM_GRACE_MS` and stands down if a chord claimed it.
    shortcut_claim_ms: AtomicI64,
    /// Where the pointer was last seen, in desktop units. Only selections
    /// without a mouse gesture or usable AX bounds use this fallback; mouse
    /// selection reads carry their own frozen release point.
    last_pointer: Mutex<Option<(i32, i32)>>,
    /// The anchor the shown candidate was placed against, in desktop units.
    /// Kept apart from `candidate.anchor_rect`, which stays the selection's own
    /// bounds: that is what replacement compares against a live re-read.
    placement_anchor: Mutex<Option<Rect>>,
    /// Owner session id while the desktop region picker holds the screen
    /// (`capture::region_picker`). Scoped by session id so a retiring session's
    /// cleanup can never unpause a newer region-pick session (#23).
    region_pick_owner: Mutex<Option<String>>,
    /// Candidate currently in an admitted main-window handoff (`showMainWindow`).
    /// Prevents the OS focus-change notification caused by focusing Cognia's
    /// own main window from dismissing the candidate before staging commits (#11).
    handoff_candidate_id: Mutex<Option<String>>,
    /// Monotonic toggle sequence for `selection_toolbar_set_interactive`, so a
    /// delayed `interactive = true` cannot overtake a newer `interactive = false`
    /// on the same candidate (#19).
    interactive_generation: Arc<AtomicU64>,
}

#[derive(Clone, Default)]
pub struct SelectionToolbarState {
    inner: Arc<SelectionToolbarInner>,
}

impl SelectionToolbarState {
    fn is_running(&self) -> bool {
        self.inner
            .active
            .lock()
            .as_ref()
            .is_some_and(|monitor| !monitor.task.inner().is_finished())
    }

    /// Record the region-pick hold in memory (pure, no window/AppKit I/O) so
    /// callers holding a lightweight lifecycle lock can claim the pause
    /// atomically without risking a main-thread deadlock (#23).
    pub fn hold_for_region_pick(&self, session_id: &str) {
        pause_candidates_for_region_pick(&self.inner, session_id);
    }

    /// Hide any visible toolbar before the region picker freezes the display.
    /// Must be called outside any synchronous lock also taken on the main thread.
    pub fn dismiss_for_region_pick<R: Runtime>(&self, app: &AppHandle<R>) {
        dismiss(app, &self.inner, DismissReason::Interrupted);
    }

    pub fn resume_after_region_pick(&self, session_id: &str) {
        resume_candidates_for_region_pick(&self.inner, session_id);
    }
}

fn pause_candidates_for_region_pick(inner: &SelectionToolbarInner, session_id: &str) {
    *inner.region_pick_owner.lock() = Some(session_id.to_string());
}

fn resume_candidates_for_region_pick(inner: &SelectionToolbarInner, session_id: &str) {
    let mut owner = inner.region_pick_owner.lock();
    if owner.as_deref() == Some(session_id) {
        *owner = None;
    }
}

/// Refuse to show a candidate while the region picker holds the screen.
fn require_no_region_pick(inner: &SelectionToolbarInner) -> Result<(), String> {
    if inner.region_pick_owner.lock().is_some() {
        return Err("selection candidates are paused while a region is being picked".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn selection_toolbar_start(
    app: AppHandle,
    automation: State<'_, AutomationState>,
    state: State<'_, SelectionToolbarState>,
    args: Option<SelectionToolbarStartArgs>,
) -> Result<SelectionToolbarStatus, String> {
    let args = args.unwrap_or_default();
    if args.mode == SelectionToolbarMode::Off {
        return selection_toolbar_stop(app, automation, state).await;
    }
    if !SELECTION_SUPPORTED {
        return Err("the selection toolbar is not available on this platform".into());
    }
    let _lifecycle = state.inner.lifecycle.lock().await;
    *state.inner.mode.lock() = args.mode;
    *state.inner.rules.lock() = SourceRules::new(args.disabled_apps, args.disabled_sites);
    if state.is_running() {
        dismiss(&app, &state.inner, DismissReason::Interrupted);
        // What the first start could not get may be available now: the
        // permission was granted, or another application let go of a chord.
        ensure_selection_events(&state.inner, &automation.handle).await;
        bind_action_shortcuts(&app);
        return toolbar_health_status(&app, &automation, &state).await;
    }
    // A monitor whose task ended on its own still holds its subscriptions.
    let ended = state.inner.active.lock().take();
    if let Some(ended) = ended {
        ended.retire(&automation.handle);
    }

    // Build and convert the overlay up-front rather than lazily on the first
    // selection. `ensure_window` now waits for the AppKit thread (up to 5s), and
    // it used to be called from the monitor task — blocking a tokio worker for
    // that long. Doing it here also means a conversion failure surfaces as a
    // failed `start` the settings toggle can report, instead of as a toolbar
    // that quietly steals focus forever.
    let app_handle = app.clone();
    let setup =
        tauri::async_runtime::spawn_blocking(move || ensure_window(&app_handle).map(|_| ()))
            .await
            .map_err(|error| format!("selection toolbar window setup panicked: {error}"))
            .and_then(|result| result);

    let mut subscription = match setup.and_then(|()| automation.input_monitor.subscribe(128)) {
        Ok(subscription) => subscription,
        Err(error) => {
            *state.inner.mode.lock() = SelectionToolbarMode::Off;
            if let Err(cleanup) = release_toolbar_window(&app).await {
                log::warn!("selection toolbar: cleanup after failed start: {cleanup}");
            }
            return Err(error);
        }
    };
    let mut receiver = subscription.take_receiver();
    let mut selection_subscription = selection_events::subscribe(64);
    let mut selection_receiver = selection_subscription.take_receiver();

    let coordinator = state.inner.clone();
    let automation_handle = automation.handle.clone();
    let app_handle = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        // All of this is loop-local rather than shared state: exactly one task
        // reads and writes it, so there is nothing to synchronize.
        let mut gesture = GestureTracker::default();
        let mut selection_release: Option<(i32, i32)> = None;
        let mut settle = SettleState::default();
        // The in-flight selection read, so a superseding gesture can cancel it
        // rather than letting a stale answer race the fresh one.
        let mut pending_read: Option<tauri::async_runtime::JoinHandle<()>> = None;

        loop {
            tokio::select! {
                event = receiver.recv() => {
                    let Some(event) = event else { break };
                    if let Some(point) = pointer_position(&event) {
                        *coordinator.last_pointer.lock() = Some(point);
                    }
                    match event {
                        InputEvent::MouseDown { x, y, button, ts_ms } => {
                            let inside = point_inside_toolbar(&app_handle, &coordinator, x, y);
                            if button == InputButton::Left {
                                selection_release = None;
                                let ours = inside || require_no_region_pick(&coordinator).is_err();
                                gesture.press(PressRecord { x, y, ts_ms }, ours);
                            }
                            if !inside {
                                settle.clear();
                                if let Some(handle) = pending_read.take() {
                                    handle.abort();
                                }
                                dismiss(&app_handle, &coordinator, DismissReason::Interrupted);
                            }
                        }
                        InputEvent::MouseUp {
                            x,
                            y,
                            button: InputButton::Left,
                            ts_ms,
                        } => {
                            let Some(intent) = gesture.release(PressRecord { x, y, ts_ms }) else {
                                continue;
                            };
                            selection_release = Some((x, y));

                            if *coordinator.mode.lock() != SelectionToolbarMode::Automatic {
                                settle.clear();
                                continue;
                            }

                            match resolve_trigger(intent, settle.is_armed()) {
                                // The observer already saw this gesture; its
                                // settle timer fires next tick now that the
                                // mid-drag interlock is released. Reading here
                                // too would duplicate the work.
                                Some(SelectionTrigger::AxObserver) => {}
                                Some(SelectionTrigger::Click) => {
                                    settle.clear();
                                    if let Some(handle) = pending_read.take() {
                                        handle.abort();
                                    }
                                    pending_read = spawn_publish(
                                        &app_handle,
                                        &coordinator,
                                        &automation_handle,
                                        SelectionTrigger::Click,
                                        intent,
                                        selection_release,
                                    );
                                }
                                // A plain click on an app that posts nothing.
                                // This is the common case, and it now costs
                                // nothing at all.
                                None => {}
                            }
                        }
                        InputEvent::Scroll { x, y, .. } => {
                            // Scrolling inside the More menu, language list, or
                            // result sheet stays within the toolbar's own hit
                            // rects and must not dismiss it (#21).
                            if !point_inside_toolbar(&app_handle, &coordinator, x, y) {
                                settle.clear();
                                if let Some(handle) = pending_read.take() {
                                    handle.abort();
                                }
                                dismiss(&app_handle, &coordinator, DismissReason::Interrupted);
                            }
                        }
                        InputEvent::KeyDown {
                            vk,
                            modifiers,
                            ts_ms,
                            ..
                        } => {
                            selection_release = None;
                            if handle_key_down(
                                &app_handle,
                                &coordinator,
                                vk,
                                modifiers,
                                ts_ms,
                                settle.is_armed(),
                            ) {
                                settle.clear();
                                if let Some(handle) = pending_read.take() {
                                    handle.abort();
                                }
                            }
                        }
                        _ => {}
                    }
                }

                signal = selection_receiver.recv() => {
                    let Some(signal) = signal else { continue };
                    // The user is working in the toolbar. That is not a
                    // selection elsewhere, and neither is the focus arriving
                    // there.
                    if toolbar_is_focused(&app_handle, &coordinator)
                        && (coordinator.interactive.load(Ordering::SeqCst)
                            || is_own_process(signal.pid))
                    {
                        continue;
                    }
                    // A chord reads the selection by itself. A notification
                    // about that same selection can arrive after the chord, and
                    // must not cancel what the user just asked for.
                    if !signal.is_empty_selection()
                        && coordinator.explicit_captures.load(Ordering::SeqCst) > 0
                    {
                        continue;
                    }
                    let automatic = *coordinator.mode.lock() == SelectionToolbarMode::Automatic;
                    match settle_decision(signal.selected_len, signal.at_ms) {
                        SettleAction::DismissNow => {
                            // Raising Cognia's own main window for an admitted
                            // composer handoff fires an OS FocusChanged with
                            // `selected_len == 0` (which can arrive slightly
                            // before tao reports `main.is_focused() == true`).
                            // Keep the handed-off candidate alive across that
                            // intentional focus transfer while Escape, clicks
                            // outside, account changes, and source
                            // SelectionChanged still dismiss immediately (#11).
                            if focus_change_belongs_to_main_handoff(
                                &coordinator,
                                signal.kind,
                                signal.pid,
                            ) {
                                continue;
                            }
                            settle.clear();
                            if let Some(read) = pending_read.take() {
                                read.abort();
                            }
                            dismiss(&app_handle, &coordinator, DismissReason::Interrupted);
                        }
                        SettleAction::Ignore => {
                            settle.clear();
                            if let Some(read) = pending_read.take() {
                                read.abort();
                            }
                            // A long live selection must also retire any older
                            // candidate. Otherwise the next action chord would
                            // dispatch against stale short text instead of
                            // taking the on-demand 20k capture path.
                            dismiss(&app_handle, &coordinator, DismissReason::Interrupted);
                        }
                        // Re-arming pushes the deadline out, so a burst of
                        // keystrokes collapses into a single publish once the
                        // user stops moving the caret. In Manual mode we never
                        // arm auto-detection timers, so explicit shortcuts
                        // cannot be superseded (#20).
                        SettleAction::Arm { deadline_ms } => {
                            if let Some(read) = pending_read.take() {
                                read.abort();
                            }
                            dismiss(&app_handle, &coordinator, DismissReason::Interrupted);
                            if automatic {
                                let gen = coordinator.capture_generation.load(Ordering::SeqCst);
                                settle.arm(deadline_ms, gen);
                            } else {
                                settle.clear();
                            }
                        }
                    }
                }

                _ = settle_sleep(settle.deadline_ms) => {
                    let armed = settle;
                    settle.clear();
                    // Mid-drag the selection is still changing under the
                    // cursor; the mouse-up will publish it. Firing here would
                    // pop the capsule out from under the moving pointer.
                    if gesture.button_down() {
                        continue;
                    }
                    if *coordinator.mode.lock() != SelectionToolbarMode::Automatic
                        || !armed.matches_generation(
                            coordinator.capture_generation.load(Ordering::SeqCst),
                        )
                    {
                        continue;
                    }
                    if let Some(handle) = pending_read.take() {
                        handle.abort();
                    }
                    pending_read = spawn_publish(
                        &app_handle,
                        &coordinator,
                        &automation_handle,
                        SelectionTrigger::AxObserver,
                        ClickIntent::Ignore,
                        selection_release,
                    );
                }
            }
        }
    });

    *state.inner.active.lock() = Some(ActiveSelectionMonitor {
        _subscription: subscription,
        _selection_subscription: selection_subscription,
        event_subscription: None,
        task,
    });
    ensure_selection_events(&state.inner, &automation.handle).await;
    bind_action_shortcuts(&app);
    toolbar_health_status(&app, &automation, &state).await
}

/// Ask the automation backend for selection notifications, unless a live
/// subscription exists. The caller holds the lifecycle lock.
///
/// On macOS this starts the AXObserver thread; on Windows it registers the UIA
/// 20014 handler. A backend that cannot do it (macOS without the Accessibility
/// grant) leaves the bus silent and the click path carries the feature. That
/// has to be retried, not remembered: the grant usually comes after the start,
/// and a crashed backend takes the subscription with it.
async fn ensure_selection_events(inner: &SelectionToolbarInner, automation: &AutomationHandle) {
    {
        let mut active = inner.active.lock();
        let Some(monitor) = active.as_mut() else {
            return;
        };
        if selection_events_live(monitor, automation) {
            return;
        }
        monitor.event_subscription = None;
    }
    let subscription = match automation.subscribe_selection_events().await {
        Ok(subscription) => subscription,
        Err(error) => {
            log::debug!("selection toolbar: selection events unavailable: {error}");
            return;
        }
    };
    if let Some(monitor) = inner.active.lock().as_mut() {
        monitor.event_subscription = Some(subscription);
        return;
    }
    automation.release_selection_events(subscription);
}

fn selection_events_live(monitor: &ActiveSelectionMonitor, automation: &AutomationHandle) -> bool {
    monitor
        .event_subscription
        .as_ref()
        .is_some_and(|subscription| automation.selection_events_live(subscription))
}

/// Sleep until the settle deadline, or forever when nothing is armed.
///
/// `tokio::select!` polls every branch each iteration, so the disarmed case
/// needs a future that simply never completes rather than one that returns
/// immediately and spins the loop.
async fn settle_sleep(deadline_ms: Option<i64>) {
    let Some(deadline_ms) = deadline_ms else {
        std::future::pending::<()>().await;
        return;
    };
    let remaining = deadline_ms.saturating_sub(now_ms()).max(0) as u64;
    tokio::time::sleep(Duration::from_millis(remaining)).await;
}

async fn release_toolbar_window<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    crate::pet_window::destroy_overlay_panel(
        app,
        SELECTION_TOOLBAR_LABEL,
        crate::pet_window::OverlayPanelRole::SelectionToolbar,
    )
    .await
}

#[tauri::command]
pub async fn selection_toolbar_stop(
    app: AppHandle,
    automation: State<'_, AutomationState>,
    state: State<'_, SelectionToolbarState>,
) -> Result<SelectionToolbarStatus, String> {
    let _lifecycle = state.inner.lifecycle.lock().await;
    *state.inner.mode.lock() = SelectionToolbarMode::Off;
    dismiss(&app, &state.inner, DismissReason::Interrupted);
    // Take the monitor out under the lock, then do the async teardown outside
    // it — a parking_lot guard must never be held across an `.await`.
    let active = state.inner.active.lock().take();
    if let Some(active) = active {
        active.retire(&automation.handle);
    }
    unbind_action_shortcuts(&app);
    automation.input_monitor.stop_if_idle();
    // Nothing is observed any more, so this is a stop whatever becomes of the
    // hidden window. Reporting an error here made the switch jump back to "on".
    if let Err(error) = release_toolbar_window(&app).await {
        log::warn!("selection toolbar: the window is not removed yet: {error}");
    }
    toolbar_health_status(&app, &automation, &state).await
}

/// Whether a stopped toolbar still has its window.
fn cleanup_pending<R: Runtime>(app: &AppHandle<R>, mode: SelectionToolbarMode) -> bool {
    mode == SelectionToolbarMode::Off
        && (toolbar_window_is_closing()
            || app.get_webview_window(SELECTION_TOOLBAR_LABEL).is_some())
}

fn toolbar_window_is_closing() -> bool {
    crate::pet_window::overlay_panel_is_destroying(
        crate::pet_window::OverlayPanelRole::SelectionToolbar,
    )
}

/// Finish what an earlier start or stop could not. Status is asked for exactly
/// when it matters, after the user came back from System Settings for example,
/// so this needs no timer. A start or stop in progress does it by itself.
async fn repair(app: &AppHandle, automation: &AutomationState, state: &SelectionToolbarState) {
    let Ok(_lifecycle) = state.inner.lifecycle.try_lock() else {
        return;
    };
    let mode = *state.inner.mode.lock();
    if mode != SelectionToolbarMode::Off {
        ensure_selection_events(&state.inner, &automation.handle).await;
    } else if cleanup_pending(app, mode) && !toolbar_window_is_closing() {
        // The removal itself could not be queued. One that was queued ends on
        // its own (`recover_late_removal`).
        if let Err(error) = release_toolbar_window(app).await {
            log::warn!("selection toolbar: the window is not removed yet: {error}");
        }
    }
}

fn probe_state(
    value: crate::automation::platform::shared::input_monitoring::ProbeState,
) -> SelectionProbeState {
    use crate::automation::platform::shared::input_monitoring::ProbeState;
    match value {
        ProbeState::Ok => SelectionProbeState::Ok,
        ProbeState::Missing => SelectionProbeState::Missing,
        ProbeState::Unknown => SelectionProbeState::Unknown,
        ProbeState::NotApplicable => SelectionProbeState::NotApplicable,
    }
}

fn accessibility_probe() -> SelectionProbeState {
    #[cfg(target_os = "macos")]
    {
        if crate::automation::platform::ax::accessibility_trusted() {
            SelectionProbeState::Ok
        } else {
            SelectionProbeState::Missing
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        SelectionProbeState::NotApplicable
    }
}

fn screen_recording_probe() -> SelectionProbeState {
    #[cfg(target_os = "macos")]
    {
        if crate::automation::platform::shared::screen_capture::screen_capture_permitted() {
            SelectionProbeState::Ok
        } else {
            SelectionProbeState::Missing
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        SelectionProbeState::NotApplicable
    }
}

async fn uia_probe(automation: &AutomationState) -> SelectionProbeState {
    #[cfg(target_os = "windows")]
    {
        match automation.handle.capabilities().await {
            Ok(capabilities) if capabilities.has_uia => SelectionProbeState::Ok,
            Ok(_) => SelectionProbeState::Missing,
            Err(_) => SelectionProbeState::Unknown,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = automation;
        SelectionProbeState::NotApplicable
    }
}

async fn toolbar_health_status(
    app: &AppHandle,
    automation: &AutomationState,
    state: &SelectionToolbarState,
) -> Result<SelectionToolbarStatus, String> {
    let uia = uia_probe(automation).await;
    let (shortcut_activation_active, failed_shortcuts) = {
        let shortcuts = app.state::<Arc<crate::shortcuts::ShortcutRegistry>>();
        (
            shortcuts.selection_scope_active(),
            shortcuts.failed_selection_shortcuts(),
        )
    };
    let ocr_available = !app
        .state::<cognia_ocr::NativeOcrRegistry>()
        .available_ids()
        .await
        .is_empty();
    let running = state.is_running();
    let selection_events = match state.inner.active.lock().as_ref() {
        Some(monitor) if running && selection_events_live(monitor, &automation.handle) => {
            SelectionEventsState::Ok
        }
        _ if running => SelectionEventsState::Unavailable,
        _ => SelectionEventsState::Off,
    };
    let has_candidate = state.inner.candidate.lock().is_some();
    let mode = *state.inner.mode.lock();
    let last_source = state.inner.last_source.lock().clone();
    let last_failure = state.inner.last_failure.lock().clone();
    Ok(SelectionToolbarStatus {
        supported: SELECTION_SUPPORTED,
        running,
        selection_events,
        cleanup_pending: cleanup_pending(app, mode),
        failed_shortcuts,
        last_source,
        last_failure,
        has_candidate,
        mode,
        accessibility: accessibility_probe(),
        input_monitoring: probe_state(
            crate::automation::platform::shared::input_monitoring::input_monitoring_state(),
        ),
        screen_recording: screen_recording_probe(),
        uia,
        ocr_available,
        shortcut_activation_active,
        replace_available: false,
    })
}

#[tauri::command]
pub async fn selection_toolbar_status(
    app: AppHandle,
    automation: State<'_, AutomationState>,
    state: State<'_, SelectionToolbarState>,
) -> Result<SelectionToolbarStatus, String> {
    repair(&app, &automation, &state).await;
    toolbar_health_status(&app, &automation, &state).await
}

fn selection_ipc_allowed(caller: &str, write_result: bool) -> bool {
    caller == "main" || (caller == SELECTION_TOOLBAR_LABEL && !write_result)
}

#[tauri::command]
pub async fn selection_toolbar_current_candidate(
    state: State<'_, SelectionToolbarState>,
    window: WebviewWindow,
) -> Result<Option<ExternalSelectionCandidate>, String> {
    if !selection_ipc_allowed(window.label(), false) {
        return Err("selection text is unavailable in this window".into());
    }
    let current = state.inner.candidate.lock();
    let mut candidate = current
        .as_ref()
        .filter(|candidate| candidate_has_current_account(candidate))
        .cloned();
    if let Some(candidate) = candidate.as_mut() {
        if window.label() == SELECTION_TOOLBAR_LABEL {
            candidate.activation_shortcut = state.inner.pending_shortcut.lock().take();
        }
    }
    Ok(candidate)
}

#[tauri::command]
pub async fn selection_toolbar_capture_clipboard(
    app: AppHandle,
) -> Result<Option<ExternalSelectionCandidate>, String> {
    capture_clipboard_candidate(&app, None).await
}

/// Carry selection-derived results through caller-checked IPC rather than events.
#[tauri::command]
pub async fn selection_toolbar_action_result(
    state: State<'_, SelectionToolbarState>,
    window: WebviewWindow,
    candidate_id: String,
    request_id: String,
    result: Option<serde_json::Value>,
) -> Result<Option<serde_json::Value>, String> {
    if !selection_ipc_allowed(window.label(), result.is_some()) {
        return Err("selection results are unavailable in this window".into());
    }
    if request_id.len() > 128
        || result
            .as_ref()
            .is_some_and(|value| value.to_string().len() > 1_000_000)
    {
        return Err("invalid selection result".into());
    }
    let current = state.inner.candidate.lock();
    if !current.as_ref().is_some_and(|candidate| {
        candidate.id == candidate_id && candidate_has_current_account(candidate)
    }) {
        return Err("selection candidate is stale".into());
    }
    let mut stored = state.inner.action_result.lock();
    if let Some(value) = result {
        *stored = Some((request_id, value));
        return Ok(None);
    }
    Ok(stored
        .as_ref()
        .filter(|(id, _)| *id == request_id)
        .map(|(_, value)| value.clone()))
}

struct SelectionControlMessage {
    token: String,
    event_name: String,
    recipient: &'static str,
    payload: serde_json::Value,
    account_epoch: u64,
    expires: Instant,
}

fn selection_control_recipient(sender: &str, event_name: &str) -> Option<&'static str> {
    match (sender, event_name) {
        ("native", SELECTION_SHORTCUT_EVENT) => Some(SELECTION_TOOLBAR_LABEL),
        ("native", SELECTION_STAGE_EVENT)
        | (
            SELECTION_TOOLBAR_LABEL,
            "selection://action-request"
            | "selection://action-cancel"
            | "selection://consent-response"
            | "selection://open-result"
            | "selection://speech-stop",
        ) => Some("main"),
        (
            "main",
            "selection://consent"
            | "selection://action-catalog"
            | "selection://action-result"
            | "selection://result"
            | "selection://open-result-ack"
            | "selection://accepted"
            | "selection://speech",
        ) => Some(SELECTION_TOOLBAR_LABEL),
        _ => None,
    }
}

fn queue_selection_control<R: Runtime>(
    app: &AppHandle<R>,
    inner: &SelectionToolbarInner,
    sender: &str,
    event_name: &str,
    payload: serde_json::Value,
) -> Result<(), String> {
    let recipient = selection_control_recipient(sender, event_name)
        .ok_or("selection control is unavailable in this window")?;
    let limit = if event_name == "selection://action-catalog" {
        1_000_000
    } else {
        8_192
    };
    if payload.to_string().len() > limit {
        return Err("invalid selection control payload".into());
    }
    let token = uuid::Uuid::new_v4().to_string();
    let account_epoch = cognia_companion_security::host_identity::account_binding_epoch();
    {
        let mut messages = inner.control_messages.lock();
        let now = Instant::now();
        messages.retain(|message| message.account_epoch == account_epoch && message.expires > now);
        if messages.len() >= 64 {
            messages.pop_front();
        }
        messages.push_back(SelectionControlMessage {
            token: token.clone(),
            event_name: event_name.to_owned(),
            recipient,
            payload,
            account_epoch,
            expires: now + Duration::from_secs(60),
        });
    }
    app.emit_to(EventTarget::webview_window(recipient), event_name, token)
        .map_err(|error| error.to_string())
}

/// The event bus only announces a one-shot token. Tauri allows unrestricted
/// event listeners, so only a caller-checked IPC can consume the message.
#[tauri::command]
pub async fn selection_toolbar_control(
    app: AppHandle,
    state: State<'_, SelectionToolbarState>,
    window: WebviewWindow,
    event_name: String,
    payload: Option<serde_json::Value>,
    token: Option<String>,
) -> Result<Option<serde_json::Value>, String> {
    let caller = window.label();
    if !selection_ipc_allowed(caller, false) {
        return Err("selection control is unavailable in this window".into());
    }
    match (payload, token) {
        (Some(payload), None) => {
            // Host-local handoff fence: `main` marks the live candidate before
            // calling `show_main_window` so the resulting FocusChanged signal
            // does not dismiss the candidate before post-reveal validation (#11).
            if caller == "main" && event_name == "selection://handoff" {
                let candidate_id = payload
                    .get("candidateId")
                    .and_then(|value| value.as_str())
                    .ok_or("selection handoff requires candidateId")?;
                let active = payload
                    .get("active")
                    .and_then(|value| value.as_bool())
                    .ok_or("selection handoff requires active")?;
                set_main_handoff_state(&state.inner, candidate_id, active)?;
                return Ok(None);
            }
            queue_selection_control(&app, &state.inner, caller, &event_name, payload)?;
            Ok(None)
        }
        (None, Some(token)) => {
            let account_epoch = cognia_companion_security::host_identity::account_binding_epoch();
            let now = Instant::now();
            let mut messages = state.inner.control_messages.lock();
            messages
                .retain(|message| message.account_epoch == account_epoch && message.expires > now);
            let index = messages.iter().position(|message| {
                message.token == token
                    && message.event_name == event_name
                    && message.recipient == caller
            });
            Ok(index
                .and_then(|index| messages.remove(index))
                .map(|message| message.payload))
        }
        _ => Err("invalid selection control operation".into()),
    }
}

#[tauri::command]
pub async fn selection_toolbar_execute(
    app: AppHandle,
    state: State<'_, SelectionToolbarState>,
    candidate_id: String,
    action: SelectionToolbarAction,
    request_id: String,
) -> Result<(), String> {
    let candidate = state
        .inner
        .candidate
        .lock()
        .clone()
        .filter(|candidate| {
            candidate.id == candidate_id && candidate_has_current_account(candidate)
        })
        .ok_or_else(|| "selection candidate is stale".to_string())?;

    if *state.inner.mode.lock() == SelectionToolbarMode::Off
        || source_is_excluded(&state.inner.rules.lock(), &candidate)
        || candidate.source_subrole.as_deref() == Some("AXSecureTextField")
        || (candidate.origin == SelectionOrigin::Ocr
            && matches!(
                action,
                SelectionToolbarAction::OpenLink { .. }
                    | SelectionToolbarAction::ComposeEmail { .. }
            ))
    {
        return Err("selection action is unavailable for this source".into());
    }
    let holds_toolbar = action.holds_toolbar();
    match action {
        SelectionToolbarAction::Copy => {
            app.clipboard()
                .write_text(candidate.text.clone())
                .map_err(|error| error.to_string())?;
        }
        // Hands off to the browser or the mail client. `open_target` re-parses
        // and refuses anything but http(s)/mailto it built itself, so a bad
        // payload fails loudly here rather than reaching the shell.
        ref action if action.launches_externally() => {
            let target = action
                .open_target(&candidate.text)
                .ok_or_else(|| "selection action carried an unusable target".to_string())?;
            tauri_plugin_opener::OpenerExt::opener(&app)
                .open_url(target, None::<&str>)
                .map_err(|error| error.to_string())?;
        }
        action => {
            if app.get_webview_window("main").is_none() {
                return Err("main window is unavailable".into());
            }
            let payload = serde_json::json!({
                "candidateId": candidate.id,
                "action": action,
                "requestId": request_id,
            });
            queue_selection_control(&app, &state.inner, "native", SELECTION_STAGE_EVENT, payload)?;
        }
    }
    if holds_toolbar {
        // The renderer closes these out through `selection_toolbar_finish`.
        // Hold the toolbar open meanwhile so the idle watchdog cannot pull it
        // out from under a checkmark, a spinner or a playing waveform.
        let current = state.inner.candidate.lock();
        if current
            .as_ref()
            .is_some_and(|candidate| candidate.id == candidate_id)
        {
            state.inner.keep_alive.store(true, Ordering::SeqCst);
        }
    } else {
        dismiss_matching_capture(
            &app,
            &state.inner,
            DismissReason::Completed,
            None,
            Some(&candidate_id),
        );
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ReplacementRefusal {
    RolloutDisabled,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionReplacementResult {
    pub replaced: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<ReplacementRefusal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo_expires_at: Option<i64>,
}

// The prior experimental path sent Paste and Undo to the foreground control.
// A validated selection could move before key delivery. Keep both IPCs fail
// closed until a backend can edit the exact captured control and range.
#[tauri::command]
pub async fn selection_toolbar_replace(
    state: State<'_, SelectionToolbarState>,
    candidate_id: String,
    text: String,
) -> Result<SelectionReplacementResult, String> {
    if text.is_empty() || text.chars().count() > crate::automation::selection::MAX_SELECTION_CHARS {
        return Err("selection replacement is empty or oversized".into());
    }
    let current = state.inner.candidate.lock();
    if !current
        .as_ref()
        .is_some_and(|candidate| candidate.id == candidate_id)
    {
        return Err("selection candidate is stale".into());
    }
    Ok(replacement_unavailable())
}

fn replacement_unavailable() -> SelectionReplacementResult {
    SelectionReplacementResult {
        replaced: false,
        reason: Some(ReplacementRefusal::RolloutDisabled),
        undo_expires_at: None,
    }
}

#[tauri::command]
pub async fn selection_toolbar_undo(candidate_id: String) -> Result<bool, String> {
    let _ = candidate_id;
    Ok(false)
}

#[tauri::command]
pub async fn selection_toolbar_copy_result(
    app: AppHandle,
    state: State<'_, SelectionToolbarState>,
    candidate_id: String,
    text: String,
) -> Result<(), String> {
    let current = state
        .inner
        .candidate
        .lock()
        .as_ref()
        .is_some_and(|candidate| {
            candidate.id == candidate_id && candidate_has_current_account(candidate)
        });
    if !current {
        return Err("selection candidate is stale".into());
    }
    if text.is_empty() || text.chars().count() > crate::automation::selection::MAX_SELECTION_CHARS {
        return Err("selection action result is empty or oversized".into());
    }
    app.clipboard()
        .write_text(text)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn selection_toolbar_open_permission_settings(permission: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let pane = match permission.as_str() {
            "accessibility" => "Privacy_Accessibility",
            "inputMonitoring" => "Privacy_ListenEvent",
            "screenRecording" => "Privacy_ScreenCapture",
            _ => return Err("unknown selection toolbar permission".into()),
        };
        let url = format!("x-apple.systempreferences:com.apple.preference.security?{pane}");
        let status = tauri::async_runtime::spawn_blocking(move || {
            std::process::Command::new("open").arg(url).status()
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
        return status
            .success()
            .then_some(())
            .ok_or_else(|| format!("opening System Settings failed: {status}"));
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = permission;
        Err("this platform has no permission settings pane for the selection toolbar".into())
    }
}

/// Called by the toolbar renderer once a `holds_toolbar` action has settled
/// (checkmark shown, memory written or PII-blocked, speech finished/stopped).
#[tauri::command]
pub async fn selection_toolbar_finish(
    app: AppHandle,
    state: State<'_, SelectionToolbarState>,
    candidate_id: String,
) -> Result<(), String> {
    dismiss_matching_capture(
        &app,
        &state.inner,
        DismissReason::Completed,
        None,
        Some(&candidate_id),
    );
    Ok(())
}

/// Freeze or resume the idle countdown. Driven by pointer enter/leave on the
/// capsule and by the renderer's pending / speaking states. Scoped to
/// `candidate_id` so a stale update from an expired candidate cannot clear or
/// freeze the next candidate's countdown (#19).
#[tauri::command]
pub async fn selection_toolbar_set_keep_alive(
    state: State<'_, SelectionToolbarState>,
    window: WebviewWindow,
    candidate_id: String,
    keep_alive: bool,
) -> Result<(), String> {
    if window.label() != SELECTION_TOOLBAR_LABEL {
        return Err("selection toolbar keep-alive called from wrong window".into());
    }
    let current = state.inner.candidate.lock();
    require_current_candidate(current.as_ref(), &candidate_id)?;
    state.inner.keep_alive.store(keep_alive, Ordering::SeqCst);
    if !keep_alive {
        *state.inner.idle_deadline.lock() =
            Some(Instant::now() + Duration::from_millis(IDLE_DISMISS_MS));
    }
    Ok(())
}

/// Size the native window to the renderer's measured content and re-anchor it.
///
/// `width`/`height` are the full window box in logical pixels — the content
/// plus its `SHADOW_PAD` margin — and `hit_rects` are the opaque rects inside
/// that box (the capsule, plus the language list when it is open), which is
/// what hit-testing must use. Returns the placement actually chosen, because a
/// taller measured toolbar can no longer fit above a selection that the
/// placeholder size did fit above.
#[tauri::command]
pub async fn selection_toolbar_resize(
    app: AppHandle,
    state: State<'_, SelectionToolbarState>,
    window: WebviewWindow,
    candidate_id: String,
    width: f64,
    height: f64,
    hit_rects: Vec<Rect>,
) -> Result<SelectionToolbarGeometry, String> {
    if window.label() != SELECTION_TOOLBAR_LABEL {
        return Err("selection toolbar resize called from wrong window".into());
    }
    let current = state.inner.candidate.lock();
    require_current_candidate(current.as_ref(), &candidate_id)?;
    let width = width.max(MIN_TOOLBAR_WIDTH);
    let height = height.max(MIN_TOOLBAR_HEIGHT);
    let anchor = *state.inner.placement_anchor.lock();
    let placed = window
        .set_size(LogicalSize::new(width, height))
        .map_err(|error| error.to_string())
        .and_then(|()| {
            let Some(anchor) = anchor else {
                return Ok(ToolbarPlacement::Above);
            };
            let (x, y, placement) = toolbar_position(&app, anchor, width, height);
            place_window(&window, x, y)?;
            *state.inner.hit_rects.lock() = hit_rects;
            Ok(placement)
        });
    match placed {
        Ok(placement) => Ok(SelectionToolbarGeometry { placement }),
        Err(reason) => {
            *state.inner.last_failure.lock() = Some(SelectionFailure::Resize {
                reason: reason.clone(),
                at: now_ms(),
            });
            Err(reason)
        }
    }
}

#[tauri::command]
pub async fn selection_toolbar_reveal(
    state: State<'_, SelectionToolbarState>,
    window: WebviewWindow,
    candidate_id: String,
) -> Result<(), String> {
    if window.label() != SELECTION_TOOLBAR_LABEL {
        return Err("selection toolbar reveal called from wrong window".into());
    }
    let current = state.inner.candidate.lock();
    require_current_candidate(current.as_ref(), &candidate_id)?;
    state.inner.on_screen.store(true, Ordering::SeqCst);
    let revealed = reveal_toolbar_window(&window);
    *state.inner.last_failure.lock() =
        revealed
            .as_ref()
            .err()
            .map(|reason| SelectionFailure::Reveal {
                reason: reason.clone(),
                at: now_ms(),
            });
    revealed
}

/// Reveal without focus.
///
/// On macOS this must go through the panel rather than `WebviewWindow::show`:
/// the generation check inside `reveal_overlay_panel` is what lets a dismiss
/// that lands while a reveal is queued actually cancel it. `focus: false`
/// because merely *appearing* must never take the keyboard away from the
/// document the user selected text in — only opening the language list does
/// that, via `selection_toolbar_set_interactive`.
fn reveal_toolbar_window<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let role = crate::pet_window::OverlayPanelRole::SelectionToolbar;
        let generation = crate::pet_window::current_overlay_panel_generation(role);
        crate::pet_window::reveal_overlay_panel(window, role, false, generation)
    }
    #[cfg(not(target_os = "macos"))]
    window.show().map_err(|error| error.to_string())
}

// Only macOS opens an NSPanel lifecycle in show_candidate. Other hosts
// validate the candidate, capture generation and interaction sequence.
fn toolbar_focus_allowed(interactive: bool, uses_panel: bool, panel_current: bool) -> bool {
    !interactive || !uses_panel || panel_current
}

/// Toggle the toolbar's ability to take focus, so an open dropdown can receive
/// keyboard input.
///
/// It used to also jump the window to a fixed 280px "menu height" and re-anchor
/// it for that height, which teleported the capsule ~236px up the screen the
/// moment the language menu opened. Sizing is now entirely renderer-driven via
/// `selection_toolbar_resize`: the window grows *downward* around a capsule
/// that does not move.
#[tauri::command]
pub async fn selection_toolbar_set_interactive(
    state: State<'_, SelectionToolbarState>,
    window: WebviewWindow,
    candidate_id: String,
    interactive: bool,
) -> Result<(), String> {
    if window.label() != SELECTION_TOOLBAR_LABEL {
        return Err("selection toolbar focus called from wrong window".into());
    }
    let (capture_generation, panel_generation, interactive_seq) = {
        let current = state.inner.candidate.lock();
        require_current_candidate(current.as_ref(), &candidate_id)?;
        let role = crate::pet_window::OverlayPanelRole::SelectionToolbar;
        let panel_generation = crate::pet_window::current_overlay_panel_generation(role);
        if !toolbar_focus_allowed(
            interactive,
            cfg!(target_os = "macos"),
            crate::pet_window::overlay_panel_generation_is_current(role, panel_generation),
        ) {
            return Err("selection toolbar panel lifecycle is no longer open".into());
        }
        state.inner.interactive.store(interactive, Ordering::SeqCst);
        let interactive_seq = state
            .inner
            .interactive_generation
            .fetch_add(1, Ordering::SeqCst)
            + 1;
        (
            state.inner.capture_generation.load(Ordering::SeqCst),
            panel_generation,
            interactive_seq,
        )
    };
    #[cfg(target_os = "windows")]
    {
        // Clearing `WS_EX_NOACTIVATE` is what lets the window accept the
        // keyboard at all, so the `set_focus` below is still required here.
        if state.inner.interactive_generation.load(Ordering::SeqCst) != interactive_seq
            || (interactive && !capture_is_current(&state.inner, capture_generation))
        {
            return Ok(());
        }
        set_windows_interactive(&window, interactive)?;
        if interactive
            && capture_is_current(&state.inner, capture_generation)
            && state.inner.interactive_generation.load(Ordering::SeqCst) == interactive_seq
        {
            window.set_focus().map_err(|error| error.to_string())?;
        }
    }
    // macOS: NEVER `set_focus`. Tauri routes it through tao, which calls
    // `NSApp.activateIgnoringOtherApps` — the source application deactivates,
    // its selection highlight greys out, and the user's keystrokes stop
    // reaching the document they just selected text in. The non-activating
    // panel takes the keyboard without any of that.
    //
    // Pass `expected_seq` on BOTH `true` and `false` toggles so a delayed
    // `false` from a rapid close-then-reopen cannot revoke focus from the newer
    // `true` toggle (while teardown callers pass `None` to resign unconditionally).
    #[cfg(target_os = "macos")]
    {
        let _ = capture_generation;
        let expected = interactive.then_some((
            crate::pet_window::OverlayPanelRole::SelectionToolbar,
            panel_generation,
        ));
        let expected_seq = Some((
            Arc::clone(&state.inner.interactive_generation),
            interactive_seq,
        ));
        crate::pet_window::set_overlay_panel_key(&window, interactive, expected, expected_seq)?;
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = panel_generation;
        if interactive
            && capture_is_current(&state.inner, capture_generation)
            && state.inner.interactive_generation.load(Ordering::SeqCst) == interactive_seq
        {
            window.set_focus().map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

pub fn spawn_clipboard_capture<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<SelectionToolbarState>();
    claim_key_press(&state.inner, now_ms());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let shortcut = Some("selection.captureClipboard".to_string());
        if let Err(error) = capture_clipboard_candidate(&app, shortcut).await {
            log::warn!("selection toolbar clipboard capture failed: {error}");
        }
    });
}

/// Same clock the input monitor stamps `InputEvent::ts_ms` with, so a shortcut
/// claim is directly comparable against the key press that produced it.
fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Renderer work belongs to exactly one selection lifecycle.
fn require_current_candidate(
    current: Option<&ExternalSelectionCandidate>,
    candidate_id: &str,
) -> Result<(), String> {
    if current.is_some_and(|candidate| candidate.id == candidate_id) {
        Ok(())
    } else {
        Err("selection toolbar candidate is no longer current".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_panel_lifecycle_only_blocks_focus_for_a_closed_panel() {
        assert!(toolbar_focus_allowed(true, false, false));
        assert!(!toolbar_focus_allowed(true, true, false));
        assert!(toolbar_focus_allowed(true, true, true));
        assert!(toolbar_focus_allowed(false, true, false));
    }

    /// ACL for the overlay window. The generated `all-app-commands.toml` does
    /// not cover it — that grant hangs off the `default` capability, which is
    /// scoped `windows: ["main"]`.
    const TOOLBAR_PERMISSION_TOML: &str =
        include_str!("../../permissions/selection-toolbar-app-commands.toml");
    /// The overlay's capability, which also has to grant the plugin commands
    /// its prefs go through.
    const TOOLBAR_CAPABILITY_JSON: &str = include_str!("../../capabilities/selection-toolbar.json");
    /// The renderer's own list of what the overlay invokes. Read rather than
    /// re-typed: a hand-copied mirror in this file only ever asserts that two
    /// stale lists agree with each other.
    const OVERLAY_BRIDGE_TS: &str = include_str!("../../../lib/tauri/selection-toolbar.ts");

    /// Pull the command strings out of the `OVERLAY_COMMANDS` object literal.
    fn overlay_commands_from_renderer() -> Vec<String> {
        let start = OVERLAY_BRIDGE_TS
            .find("export const OVERLAY_COMMANDS = {")
            .expect("OVERLAY_COMMANDS moved or was renamed in lib/tauri/selection-toolbar.ts");
        let body = &OVERLAY_BRIDGE_TS[start..];
        let end = body
            .find("} as const")
            .expect("OVERLAY_COMMANDS is not `as const`");
        let mut commands: Vec<String> = body[..end]
            .lines()
            .filter_map(|line| {
                let value = line.split_once(':')?.1.trim().trim_end_matches(',');
                // `listShortcuts: SHORTCUT_LIST_COMMAND` — an imported constant
                // rather than a literal, so resolve the one indirection.
                if value == "SHORTCUT_LIST_COMMAND" {
                    return Some("shortcut_list".to_string());
                }
                Some(value.strip_prefix('"')?.strip_suffix('"')?.to_string())
            })
            .collect();
        commands.sort();
        assert!(
            !commands.is_empty(),
            "parsed no commands out of OVERLAY_COMMANDS — the parser has drifted from the source"
        );
        commands
    }

    #[test]
    fn every_command_the_overlay_invokes_is_granted_to_its_window() {
        // A command missing from the TOML does not fail to build — it is
        // rejected at runtime with "Command not found", which is how the
        // content-hugging resize shipped with the toolbar permanently
        // invisible. The renderer's wrappers all invoke *through*
        // `OVERLAY_COMMANDS`, so this compares the grant against what is
        // actually called rather than against a second copy of the list.
        let mut granted: Vec<String> = TOOLBAR_PERMISSION_TOML
            .lines()
            .filter_map(|line| {
                let trimmed = line.trim().trim_end_matches(',');
                trimmed
                    .strip_prefix('"')?
                    .strip_suffix('"')
                    .map(str::to_string)
            })
            .collect();
        granted.sort();

        // Equality, not containment: an over-grant is a real finding too. This
        // window exists to be least-privilege, and a stale entry left behind
        // after a wrapper is deleted quietly widens it.
        assert_eq!(
            granted,
            overlay_commands_from_renderer(),
            "permissions/selection-toolbar-app-commands.toml and OVERLAY_COMMANDS in \
             lib/tauri/selection-toolbar.ts have diverged"
        );
    }

    #[test]
    fn the_overlay_can_load_the_pref_store_it_reads_from() {
        // `getPref`/`setPref` go through `LazyStore`, which calls
        // `plugin:store|load` before its first get — and swallows the
        // rejection (`lib/tauri/store.ts`), so a missing grant is silent: the
        // default translation language simply never arrived.
        for permission in ["store:allow-load", "store:allow-get", "store:allow-set"] {
            assert!(
                TOOLBAR_CAPABILITY_JSON.contains(permission),
                "{permission} is needed by lib/tauri/store.ts but missing from \
                 capabilities/selection-toolbar.json"
            );
        }
    }

    fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    /// A Retina laptop (1512×982pt at 2×) and a 2560×1440pt display at 1× to
    /// its right, as tao reports them on macOS.
    fn mac_displays() -> Vec<DesktopMonitor> {
        vec![
            DesktopMonitor::from_tao(rect(0, 0, 3024, 1964), rect(0, 50, 3024, 1914), 2.0, true),
            DesktopMonitor::from_tao(
                rect(1512, 0, 2560, 1440),
                rect(1512, 25, 2560, 1415),
                1.0,
                true,
            ),
        ]
    }

    #[test]
    fn only_interrupted_dismissals_skip_the_exit_animation() {
        assert!(!DismissReason::Interrupted.is_animated());
        assert!(DismissReason::Idle.is_animated());
        assert!(DismissReason::Completed.is_animated());
    }

    #[test]
    fn status_wire_shape_matches_the_renderer_contract() {
        let status = SelectionToolbarStatus {
            supported: true,
            running: true,
            selection_events: SelectionEventsState::Unavailable,
            cleanup_pending: false,
            failed_shortcuts: vec![FailedShortcutDto {
                id: "selection.copy".into(),
                chord: "alt+shift+1".into(),
                error: "taken".into(),
            }],
            last_source: None,
            last_failure: Some(SelectionFailure::Capture {
                reason: CaptureFailure::NoText,
                at: 7,
            }),
            has_candidate: false,
            mode: SelectionToolbarMode::Automatic,
            accessibility: SelectionProbeState::Missing,
            input_monitoring: SelectionProbeState::Ok,
            screen_recording: SelectionProbeState::Ok,
            uia: SelectionProbeState::NotApplicable,
            ocr_available: true,
            shortcut_activation_active: true,
            replace_available: false,
        };
        let wire = serde_json::to_value(status).unwrap();
        assert_eq!(wire["selectionEvents"], "unavailable");
        assert_eq!(wire["cleanupPending"], false);
        assert_eq!(wire["failedShortcuts"][0]["chord"], "alt+shift+1");
        assert!(wire.get("lastSource").is_none());
        assert_eq!(
            wire["lastFailure"],
            serde_json::json!({ "stage": "capture", "reason": "noText", "at": 7 })
        );
        assert_eq!(
            serde_json::to_value(CaptureFailedPayload {
                source: ActivationSource::Clipboard,
                reason: CaptureFailure::SourceChanged,
            })
            .unwrap(),
            serde_json::json!({ "source": "clipboard", "reason": "sourceChanged" })
        );
    }

    #[test]
    fn a_candidate_keeps_its_native_identity_off_the_wire() {
        let snapshot = build_text_selection("hello", "TextEdit", None, None).unwrap();
        let candidate =
            ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility)
                .with_source_element(None, None, None, false, Some(42));
        let wire = serde_json::to_value(candidate).unwrap();
        assert_eq!(wire["editable"], false);
        assert_eq!(wire["replaceCapability"], "none");
        for absent in ["sourcePid", "accountEpoch", "invokedFrom"] {
            assert!(wire.get(absent).is_none(), "{absent}");
        }
    }

    #[test]
    fn dismiss_payload_is_camel_case_tagged() {
        assert_eq!(
            serde_json::to_value(DismissPayload {
                reason: DismissReason::Interrupted
            })
            .unwrap(),
            serde_json::json!({ "reason": "interrupted" })
        );
    }

    #[test]
    fn ocr_origin_is_on_the_wire_as_its_own_trust_level() {
        // Downstream (composer chip, memory provenance) branches on this, so
        // it must not collapse into `accessibility`.
        assert_eq!(
            serde_json::to_value(SelectionOrigin::Ocr).unwrap(),
            serde_json::json!("ocr")
        );
        assert_ne!(
            serde_json::to_value(SelectionOrigin::Ocr).unwrap(),
            serde_json::to_value(SelectionOrigin::Accessibility).unwrap()
        );
    }

    #[test]
    fn republishing_the_same_selection_is_suppressed() {
        let read = |text: &str, app: &str, title: Option<&str>, anchor, url: Option<&str>| {
            ExternalSelectionCandidate::from_snapshot(
                build_text_selection(text, app, title, anchor).unwrap(),
                SelectionOrigin::Accessibility,
            )
            .with_source_element(None, url.map(str::to_string), None, false, Some(42))
        };
        let shown = read("hello", "TextEdit", None, None, None);
        assert!(is_same_selection(
            &shown,
            &read("hello", "TextEdit", None, None, None)
        ));
        for other in [
            read("goodbye", "TextEdit", None, None, None),
            read("hello", "Safari", None, None, None),
            read("hello", "TextEdit", Some("Draft"), None, None),
            read("hello", "TextEdit", None, Some(rect(50, 100, 80, 18)), None),
            read(
                "hello",
                "TextEdit",
                None,
                None,
                Some("https://example.com/"),
            ),
        ] {
            assert!(!is_same_selection(&shown, &other), "{other:?}");
        }
        let mut other_process = shown.clone();
        other_process.source_pid = Some(43);
        assert!(!is_same_selection(&shown, &other_process));
    }

    #[test]
    fn renderer_geometry_and_reveal_require_the_current_candidate() {
        let snapshot = build_text_selection("hello", "TextEdit", None, None).unwrap();
        let candidate =
            ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility);
        assert!(require_current_candidate(Some(&candidate), &candidate.id).is_ok());
        assert!(require_current_candidate(Some(&candidate), "previous-selection").is_err());
        assert!(require_current_candidate(None, &candidate.id).is_err());
    }

    #[test]
    fn a_region_pick_holds_back_new_candidates_until_its_own_session_ends() {
        let inner = SelectionToolbarInner::default();
        assert!(require_no_region_pick(&inner).is_ok());
        pause_candidates_for_region_pick(&inner, "session-1");
        let refused = require_no_region_pick(&inner).unwrap_err();
        assert!(refused.contains("region"), "{refused}");

        // Session 2 replaces session 1; session 1's late resume cannot unpause
        // session 2 (#23).
        pause_candidates_for_region_pick(&inner, "session-2");
        resume_candidates_for_region_pick(&inner, "session-1");
        assert!(require_no_region_pick(&inner).is_err());

        resume_candidates_for_region_pick(&inner, "session-2");
        assert!(require_no_region_pick(&inner).is_ok());
    }

    #[test]
    fn settle_state_disarms_when_capture_generation_advances_from_escape_or_shortcut() {
        let mut settle = SettleState::default();
        settle.arm(1_500, 7);
        assert!(settle.is_armed());
        assert!(settle.matches_generation(7));
        // Any dismissal (Escape) or manual capture increments capture_generation
        // from 7 → 8, invalidating the armed settle timer (#20).
        assert!(!settle.matches_generation(8));
        settle.clear();
        assert!(!settle.is_armed());
        assert!(!settle.matches_generation(7));
    }

    #[test]
    fn reverse_mouse_selection_uses_release_without_replacing_accessibility_bounds() {
        let snapshot =
            build_text_selection("hello", "TextEdit", None, Some(rect(600, 500, 80, 18))).unwrap();
        let candidate =
            ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility);
        let anchor = selection_placement_anchor(
            candidate.anchor_rect,
            Some((300, 200)),
            Some((900, 700)),
            &mac_displays(),
        );
        assert_eq!(anchor, rect(300, 200, 1, 1));
        assert_eq!(candidate.anchor_rect, Some(rect(600, 500, 80, 18)));
    }

    #[test]
    fn start_args_carry_mode_apps_and_hostname_rules_in_camel_case() {
        let args: SelectionToolbarStartArgs = serde_json::from_value(serde_json::json!({
            "mode": "manual",
            "disabledApps": ["1Password"],
            "disabledSites": ["example.com"]
        }))
        .unwrap();
        assert_eq!(args.mode, SelectionToolbarMode::Manual);
        assert_eq!(args.disabled_apps, vec!["1Password"]);
        assert_eq!(args.disabled_sites, vec!["example.com"]);
    }

    #[test]
    fn untargeted_replacement_is_unavailable_for_editable_selections() {
        let snapshot = build_text_selection("before", "TextEdit", Some("Draft"), None).unwrap();
        let candidate =
            ExternalSelectionCandidate::from_snapshot(snapshot, SelectionOrigin::Accessibility)
                .with_source_element(Some("AXTextArea".into()), None, None, true, Some(42));
        assert!(candidate.editable);
        assert_eq!(
            candidate.replace_capability,
            SelectionReplaceCapability::None
        );
        let result = replacement_unavailable();
        assert!(!result.replaced);
        assert_eq!(result.reason, Some(ReplacementRefusal::RolloutDisabled));
        assert_eq!(result.undo_expires_at, None);
    }

    #[test]
    fn selection_ipc_only_releases_content_to_main_and_toolbar() {
        assert!(selection_ipc_allowed("main", false));
        assert!(selection_ipc_allowed("main", true));
        assert!(selection_ipc_allowed(SELECTION_TOOLBAR_LABEL, false));
        assert!(!selection_ipc_allowed(SELECTION_TOOLBAR_LABEL, true));
        assert!(!selection_ipc_allowed("pet", false));
        assert!(!selection_ipc_allowed("pet", true));
    }

    #[test]
    fn only_the_expected_window_can_originate_selection_controls() {
        assert_eq!(
            selection_control_recipient("native", SELECTION_STAGE_EVENT),
            Some("main")
        );
        assert_eq!(
            selection_control_recipient(SELECTION_TOOLBAR_LABEL, "selection://consent-response"),
            Some("main")
        );
        assert_eq!(
            selection_control_recipient("main", "selection://consent"),
            Some(SELECTION_TOOLBAR_LABEL)
        );
        // The acknowledgement that the main window took an action over.
        assert_eq!(
            selection_control_recipient("main", "selection://accepted"),
            Some(SELECTION_TOOLBAR_LABEL)
        );
        assert_eq!(
            selection_control_recipient(SELECTION_TOOLBAR_LABEL, "selection://accepted"),
            None
        );
        assert_eq!(
            selection_control_recipient("pet", "selection://consent-response"),
            None
        );
        assert_eq!(
            selection_control_recipient(SELECTION_TOOLBAR_LABEL, SELECTION_STAGE_EVENT),
            None
        );
    }

    #[test]
    fn resize_reports_the_placement_chosen_for_the_measured_height() {
        for (height, placement) in [(48.0, "above"), (240.0, "below")] {
            let (_, _, actual) =
                position_on_monitors(rect(400, 100, 60, 20), 200.0, height, &mac_displays());
            let wire =
                serde_json::to_value(SelectionToolbarGeometry { placement: actual }).unwrap();
            assert_eq!(wire, serde_json::json!({ "placement": placement }));
        }
    }
}

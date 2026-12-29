//! Desktop region picker: freeze the display under the pointer,
//! let the user snap to a control or a window or drag a rectangle, and turn
//! the confirmed selection into a screenshot — and, when the selection is a
//! control or a window, a re-resolvable reference the agent can act on later.
//!
//! Design: `docs/plans/2026-11-17-cross-platform-desktop-region-picker.md`
//! (decisions D1–D13). The parts that matter here:
//!
//! - **Freeze first.** The display is captured *before* the overlay
//!   appears and the overlay shows that frame, so the screenshot is the
//!   picture the user drew on, and no capture-exclusion mechanism is needed —
//!   macOS 15 stopped honouring `sharingType` for ScreenCaptureKit.
//! - **Window snapping is pure.** The window list is recorded at freeze time
//!   and hit-tested in [`geometry`]. Only the control under the pointer is a
//!   live query, on the [`probe`] thread, scoped to the window found first so
//!   it never hits the overlay itself.
//! - **One slot, take-once results (§3).** [`session::PickStore`].
//! - **Layering.** Everything here is window-free. The overlay window,
//!   NSPanel conversion, focus restore and the Tauri commands live in the app
//!   shell (`src-tauri/src/capture/region_picker.rs`).
//!
//! - **Linux X11 & Wayland:** X11 freezes via `xcap` and snaps to windows from
//!   `_NET_CLIENT_LIST_STACKING` (control snapping stays off until AT-SPI is
//!   verified); Wayland invokes the interactive XDG Screenshot Portal and
//!   delivers the selected image straight into the draft pipeline.
//! - **Rollout switches ([`rollout`]):** each supported platform can still be
//!   toggled independently in Settings → Desktop.

pub mod frame;
pub mod geometry;
pub mod metrics;
pub mod pins;
pub mod probe;
pub mod reference;
pub mod rollout;
pub mod session;

mod platform;

use std::sync::{Arc, OnceLock};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use frame::FrozenFrame;
use geometry::{
    judge_element_rect, rects_within, window_at, CssPoint, CssRect, DesktopPoint, DisplayGeometry,
    ElementRectVerdict, TARGET_MOVE_TOLERANCE,
};
use probe::{HoverAnswer, ProbeWorker};
use session::{CancelOutcome, FrozenState, PickStore, ResultMeta, Ticket};

pub use frame::EncodedImage;
pub use geometry::WindowSnapshot;
pub use reference::DesktopElementReference;

/// Enumerate currently visible on-screen windows intersecting `desktop_bounds`
/// in front-to-back z-order.
///
/// Reused by the selection toolbar's OCR fallback so a screen-rect capture can
/// prove unoccluded single-window ownership before attributing text to an app.
pub fn list_visible_windows_in(
    desktop_bounds: crate::automation::types::Rect,
    own_pid: u32,
) -> Vec<WindowSnapshot> {
    let display = DisplayGeometry {
        id: String::new(),
        desktop_bounds,
        css_per_desktop_unit: 1.0,
        pixel_width: desktop_bounds.width.max(0) as u32,
        pixel_height: desktop_bounds.height.max(0) as u32,
    };
    platform::list_windows(&display, own_pid)
}

/// Where the picker was opened from. Decides what the shell hides before the
/// freeze and what it restores afterwards.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PickSource {
    /// The selection toolbar's "Capture region" action. The toolbar is
    /// dismissed before the freeze.
    SelectionToolbar,
    /// The composer's attach menu. The main window is hidden during the pick
    /// — the user is capturing *another* app — and shown again afterwards.
    Composer,
    /// The `chat.captureDesktopRegion` shortcut. Nothing is hidden: the user
    /// pressed it over whatever they want to capture.
    Shortcut,
    /// "Frame an area" for a bound background window. The main window is hidden
    /// as for the composer. The session ends with a position, never an image.
    WindowArea,
}

/// A system permission the picker can be missing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PickPermission {
    ScreenRecording,
    Accessibility,
}

/// Every way the picker refuses. Serialised with a fixed `code` the renderer
/// maps to a translated message; `CaptureFailed`'s message is for logs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(tag = "code", rename_all = "camelCase")]
pub enum PickError {
    #[error("another region selection is already in progress")]
    Busy,
    #[error("region selection is not supported on this desktop")]
    Unsupported,
    #[error("the {permission:?} permission is required")]
    PermissionRequired { permission: PickPermission },
    #[error("capture failed: {message}")]
    CaptureFailed { message: String },
    #[error("the target moved or changed before it was confirmed")]
    TargetChanged,
    #[error("the selection is larger than the attachment limit")]
    TooLarge,
    #[error("the region selection session has ended")]
    Stale,
    #[error("there is no window or control at that point")]
    NoTarget,
    #[error("the selection is too small")]
    SelectionTooSmall,
    /// The calling window may not make this call (the overlay's commands
    /// from the main window, a result read from anywhere but the main window).
    #[error("this window may not make that call")]
    Forbidden,
    /// The platform has a picker, but its switch is off ([`rollout`]).
    #[error("region selection is turned off in Settings")]
    Disabled,
    /// The switch change could not be saved, so nothing changed.
    #[error("the region selection settings could not be saved: {message}")]
    PreferencesFailed { message: String },
}

impl PickError {
    pub fn capture_failed(message: impl Into<String>) -> Self {
        PickError::CaptureFailed {
            message: message.into(),
        }
    }

    /// Whether the overlay stays up after this refusal so the user can try
    /// again, or the session is over.
    pub fn keeps_session(&self) -> bool {
        matches!(
            self,
            PickError::TargetChanged
                | PickError::TooLarge
                | PickError::NoTarget
                | PickError::SelectionTooSmall
                | PickError::Busy
        )
    }
}

/// Whether a permission is granted, missing, or irrelevant on this platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionState {
    Granted,
    Missing,
    NotRequired,
}

/// What the platform half can do, before the switches ([`rollout`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlatformCapabilities {
    /// This platform has a picker (macOS, Windows).
    pub supported: bool,
    /// `"macos"`, `"windows"` or `"linux"`.
    pub platform: String,
    pub screen_recording: PermissionState,
    pub accessibility: PermissionState,
    /// Control snapping is possible: the accessibility permission on macOS,
    /// always on Windows.
    pub element_snap: bool,
}

/// What this desktop offers. Read by every entry point before it shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickCapabilities {
    /// Entry points may show: the platform has a picker and its switch is on.
    pub supported: bool,
    /// `"macos"`, `"windows"` or `"linux"`.
    pub platform: String,
    /// The platform has a picker, whatever the switches say. Settings shows
    /// the switches only where this is true; on Linux it is false, and the
    /// switches are neither shown nor able to open anything.
    pub platform_supported: bool,
    pub screen_recording: PermissionState,
    pub accessibility: PermissionState,
    /// Snapping to individual controls right now: the picker is on, its
    /// control-snapping switch is on, and (macOS) the accessibility permission
    /// is granted. Window snapping and free selection work without it.
    pub element_snap: bool,
    pub rollout: rollout::RolloutState,
}

/// Apply the switches to what the platform can do.
fn gate(platform: PlatformCapabilities, rollout: rollout::RolloutState) -> PickCapabilities {
    let supported = platform.supported && rollout.enabled;
    PickCapabilities {
        supported,
        platform: platform.platform,
        platform_supported: platform.supported,
        screen_recording: platform.screen_recording,
        accessibility: platform.accessibility,
        element_snap: supported && rollout.element_snap && platform.element_snap,
        rollout,
    }
}

/// The frozen display as the overlay sees it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayView {
    pub id: String,
    pub css_width: f64,
    pub css_height: f64,
    pub pixel_width: u32,
    pub pixel_height: u32,
    /// In desktop units; the shell positions the overlay window with it.
    pub desktop_bounds: crate::automation::types::Rect,
    pub css_per_desktop_unit: f64,
}

/// One snap target, in the overlay's CSS pixels, clipped to the display.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowView {
    pub id: String,
    pub rect: CssRect,
    pub selectable: bool,
    pub app_name: Option<String>,
}

/// Everything the overlay needs to draw a session. Window titles are not in
/// it: the overlay labels a highlight by application, and nothing else needs
/// a title outside this process.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub session_id: String,
    pub display_generation: u64,
    pub source: PickSource,
    pub display: DisplayView,
    /// Front-most first, only those on this display.
    pub windows: Vec<WindowView>,
    pub element_snap: bool,
    pub frame_mime: String,
}

/// The overlay's hover answer.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HoverReply {
    #[serde(rename_all = "camelCase")]
    Element {
        seq: u64,
        display_generation: u64,
        rect: CssRect,
        role: Option<String>,
        name: Option<String>,
        app_name: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Window {
        seq: u64,
        display_generation: u64,
        rect: CssRect,
        app_name: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    None { seq: u64, display_generation: u64 },
    /// A newer hover replaced this one; the overlay ignores it.
    Superseded { seq: u64 },
    /// The session ended or the display was re-frozen.
    Stale { seq: u64 },
}

/// What the user confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfirmAction {
    /// The screenshot only.
    Image,
    /// The screenshot plus a reference to the highlighted control or window.
    ElementRef,
    /// Only where the selection is. What a [`PickSource::WindowArea`] session
    /// asks for, and no other session may.
    Area,
}

/// What the overlay had highlighted when the user chose "add as reference".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfirmTarget {
    Element,
    Window,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmRequest {
    pub session_id: String,
    pub display_generation: u64,
    pub action: ConfirmAction,
    /// The (possibly hand-adjusted) selection.
    pub rect: CssRect,
    /// Where the pointer was when the target was highlighted. Required for
    /// `ElementRef`.
    pub anchor: Option<CssPoint>,
    pub target: Option<ConfirmTarget>,
    /// The highlighted target's rect. Required for `ElementRef`.
    pub expected: Option<CssRect>,
}

/// Where a [`PickSource::WindowArea`] session ended up, in desktop units: the
/// part of the selection that lies on the window under its middle, and that
/// window as it was frozen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowAreaPick {
    pub session_id: String,
    pub area: crate::automation::types::Rect,
    pub process_id: u32,
    pub window: crate::automation::types::Rect,
}

/// What a confirmed session hands over.
#[derive(Debug, Clone, PartialEq)]
pub enum Picked {
    Image(Box<ResultMeta>),
    Area(WindowAreaPick),
}

/// Outcome of an OS-managed interactive screenshot portal (Linux Wayland).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortalCapture {
    Image(EncodedImage),
    Cancelled,
}

/// Session-level outcome of [`RegionPicker::capture_portal`].
#[derive(Debug, Clone, PartialEq)]
pub enum PortalOutcome {
    Completed(Box<ResultMeta>),
    Cancelled,
}

/// The picker. One per process; the shell keeps it in Tauri state.
pub struct RegionPicker {
    store: PickStore,
    probe: OnceLock<Result<ProbeWorker, String>>,
    own_pid: u32,
    preferences: rollout::PreferenceStore,
    defaults: rollout::Switches,
    active_portal_cancel:
        parking_lot::Mutex<Option<(String, u64, tokio::sync::watch::Sender<bool>)>>,
}

impl Default for RegionPicker {
    fn default() -> Self {
        Self::new()
    }
}

impl RegionPicker {
    /// The process's picker, with the switches stored on this device.
    pub fn new() -> Self {
        Self::with_rollout(
            rollout::PreferenceStore::load(rollout::PreferenceStore::default_path()),
            rollout::PLATFORM_DEFAULTS,
        )
    }

    /// A picker with the given switches: tests, and nothing else.
    pub fn with_rollout(
        preferences: rollout::PreferenceStore,
        defaults: rollout::Switches,
    ) -> Self {
        Self {
            store: PickStore::new(),
            probe: OnceLock::new(),
            own_pid: std::process::id(),
            preferences,
            defaults,
            active_portal_cancel: parking_lot::Mutex::new(None),
        }
    }

    /// Whether this desktop runs an OS-managed screenshot portal (Linux Wayland)
    /// instead of Cognia's full-display freeze overlay.
    pub fn uses_system_portal(&self) -> bool {
        platform::uses_system_portal()
    }

    /// The single capability gate every entry point reads for feature rollout/rollback.
    pub fn capabilities(&self) -> PickCapabilities {
        gate(platform::capabilities(), self.rollout())
    }

    fn rollout(&self) -> rollout::RolloutState {
        rollout::RolloutState::new(self.preferences.get(), self.defaults)
    }

    /// Save the person's switch choices and put them in force. A live
    /// session keeps the switches it froze with; the shell ends it when the
    /// picker is switched off. Results already confirmed stay takeable: an
    /// image that reached a draft is an ordinary attachment.
    pub fn set_preferences(
        &self,
        preferences: rollout::RegionPickerPreferences,
    ) -> Result<PickCapabilities, PickError> {
        self.preferences
            .set(preferences)
            .map_err(|message| PickError::PreferencesFailed { message })?;
        let rollout = self.rollout();
        log::info!(
            "region picker: switches enabled={} element_snap={} (set={:?}/{:?})",
            rollout.enabled,
            rollout.element_snap,
            preferences.enabled,
            preferences.element_snap,
        );
        Ok(self.capabilities())
    }

    /// The live session's ticket, if any.
    pub fn current(&self) -> Option<Ticket> {
        self.store.current()
    }

    /// Reserve the slot. Refuses up front when the desktop cannot do it.
    pub fn begin(&self, source: PickSource, account_epoch: u64) -> Result<Ticket, PickError> {
        let caps = self.capabilities();
        if !caps.platform_supported {
            return Err(PickError::Unsupported);
        }
        if !caps.supported {
            return Err(PickError::Disabled);
        }
        if caps.screen_recording == PermissionState::Missing {
            return Err(PickError::PermissionRequired {
                permission: PickPermission::ScreenRecording,
            });
        }
        self.store.begin(source, account_epoch, Instant::now())
    }

    /// Freeze the display under the pointer and install it. Blocking — the
    /// capture waits on the platform — so call it off the async runtime. On
    /// failure the slot is released.
    pub fn freeze(&self, ticket: &Ticket) -> Result<SessionView, PickError> {
        let result = (|| {
            // The windows stepped aside before this runs; the session may have
            // been switched off or cancelled meanwhile, and then nothing is
            // captured at all. Switched off first: that is what the person
            // did, whatever else it cancelled.
            if !self.rollout().enabled {
                return Err(PickError::Disabled);
            }
            match self.store.current() {
                Some(current)
                    if current.session_id == ticket.session_id
                        && current.generation == ticket.generation => {}
                _ => return Err(PickError::Stale),
            }
            let cursor = platform::cursor_position()
                .ok_or_else(|| PickError::capture_failed("the pointer position is unavailable"))?;
            let frozen = self.freeze_at(cursor)?;
            let view_input = frozen.clone();
            let display_generation = self.store.install(ticket, frozen)?;
            Ok(session_view(ticket, display_generation, &view_input))
        })();
        if result.is_err() {
            self.store.cancel(&ticket.session_id);
        }
        result
    }

    fn freeze_at(&self, cursor: DesktopPoint) -> Result<FrozenState, PickError> {
        // A switch turned off after the session began wins over its capture
        // (the first display, or the next one the pointer moves to).
        if !self.rollout().enabled {
            return Err(PickError::Disabled);
        }
        let (display, frame) = platform::freeze_display_at(cursor)?;
        if !display.is_valid() {
            return Err(PickError::capture_failed(
                "the frozen display has no usable geometry",
            ));
        }
        let windows = platform::list_windows(&display, self.own_pid);
        let element_snap = self.capabilities().element_snap;
        Ok(FrozenState {
            display,
            windows,
            frame,
            element_snap,
            frozen_at: Instant::now(),
        })
    }

    /// The pointer left the overlay before a press. If it is on another
    /// display now, freeze that one and return the new view; `None` when it
    /// is still on the frozen display. Blocking.
    pub fn follow_cursor(&self, session_id: &str) -> Result<Option<SessionView>, PickError> {
        let snapshot = self.store.snapshot(session_id)?;
        if snapshot.phase != session::Phase::Selecting {
            return Ok(None);
        }
        let Some(cursor) = platform::cursor_position() else {
            return Ok(None);
        };
        if snapshot.frozen.display.contains_desktop_point(cursor) {
            return Ok(None);
        }
        let frozen = self.freeze_at(cursor)?;
        let view_input = frozen.clone();
        let display_generation =
            self.store
                .replace_display(session_id, snapshot.ticket.generation, frozen)?;
        Ok(Some(session_view(
            &snapshot.ticket,
            display_generation,
            &view_input,
        )))
    }

    /// The frozen frame for the overlay.
    pub fn frame(&self, session_id: &str) -> Result<(Arc<Vec<u8>>, &'static str), PickError> {
        let snapshot = self.store.snapshot(session_id)?;
        Ok((
            Arc::clone(&snapshot.frozen.frame.overlay_bytes),
            snapshot.frozen.frame.overlay_mime,
        ))
    }

    fn probe(&self) -> Option<&ProbeWorker> {
        self.probe
            .get_or_init(|| {
                ProbeWorker::spawn(Arc::new(platform::new_probe)).map_err(|error| {
                    log::warn!("region picker: element probe thread failed to start: {error}");
                    error.to_string()
                })
            })
            .as_ref()
            .ok()
    }

    /// What is under the pointer.
    pub async fn hover(
        &self,
        session_id: &str,
        display_generation: u64,
        seq: u64,
        point: CssPoint,
    ) -> HoverReply {
        let Ok(snapshot) = self.store.snapshot(session_id) else {
            return HoverReply::Stale { seq };
        };
        if snapshot.display_generation != display_generation
            || snapshot.phase != session::Phase::Selecting
        {
            return HoverReply::Stale { seq };
        }
        let display = &snapshot.frozen.display;
        let desktop = display.css_to_desktop(point);
        let Some(window) = window_at(&snapshot.frozen.windows, desktop)
            .filter(|window| window.selectable)
            .cloned()
        else {
            return HoverReply::None {
                seq,
                display_generation,
            };
        };
        let window_reply = |display: &DisplayGeometry| HoverReply::Window {
            seq,
            display_generation,
            rect: display
                .clip_css(display.desktop_rect_to_css(window.bounds))
                .unwrap_or(CssRect {
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: 0.0,
                }),
            app_name: window.app_name.clone(),
        };
        if !snapshot.frozen.element_snap {
            return window_reply(display);
        }
        let Some(probe) = self.probe() else {
            return window_reply(display);
        };
        let answer = probe.hover(window.clone(), desktop).await;
        // The session may have ended or re-frozen while the app answered.
        match self.store.snapshot(session_id) {
            Ok(now)
                if now.display_generation == display_generation
                    && now.phase == session::Phase::Selecting => {}
            _ => return HoverReply::Stale { seq },
        }
        match answer {
            HoverAnswer::Superseded => HoverReply::Superseded { seq },
            HoverAnswer::Hit(Some(hit)) => {
                match judge_element_rect(hit.rect, window.bounds, desktop) {
                    ElementRectVerdict::Element(rect) => HoverReply::Element {
                        seq,
                        display_generation,
                        rect: display
                            .clip_css(display.desktop_rect_to_css(rect))
                            .unwrap_or_else(|| display.desktop_rect_to_css(rect)),
                        role: hit.role,
                        name: hit.name,
                        app_name: window.app_name.clone(),
                    },
                    ElementRectVerdict::Window | ElementRectVerdict::Reject => {
                        window_reply(display)
                    }
                }
            }
            HoverAnswer::Hit(None) | HoverAnswer::Unavailable => window_reply(display),
        }
    }

    /// Confirm a selection. On a recoverable refusal the session goes back to
    /// selecting; otherwise it is over.
    pub async fn confirm(
        &self,
        request: ConfirmRequest,
        account_epoch: u64,
    ) -> Result<Picked, PickError> {
        let snapshot = self.store.begin_confirm(&request.session_id)?;
        let ticket = snapshot.ticket.clone();
        let outcome = self.confirm_inner(&request, &snapshot, account_epoch).await;
        match outcome {
            Ok(Confirmed::Image(image, rect, element)) => self
                .store
                .finish(
                    &ticket,
                    image,
                    snapshot.frozen.display.id.clone(),
                    rect,
                    element.map(|element| *element),
                    chrono::Utc::now().timestamp_millis(),
                    Instant::now(),
                )
                .map(|meta| Picked::Image(Box::new(meta))),
            Ok(Confirmed::Area(pick)) => {
                self.store.finish_without_result(&ticket)?;
                Ok(Picked::Area(pick))
            }
            Err(error) => {
                if error.keeps_session() {
                    self.store
                        .abort_confirm(&request.session_id, ticket.generation);
                } else {
                    self.store.cancel(&request.session_id);
                }
                Err(error)
            }
        }
    }

    async fn confirm_inner(
        &self,
        request: &ConfirmRequest,
        snapshot: &session::SessionSnapshot,
        account_epoch: u64,
    ) -> Result<Confirmed, PickError> {
        if snapshot.ticket.account_epoch != account_epoch {
            return Err(PickError::Stale);
        }
        if snapshot.display_generation != request.display_generation {
            return Err(PickError::Stale);
        }
        let display = snapshot.frozen.display.clone();
        let clipped = display
            .clip_css(request.rect)
            .ok_or(PickError::SelectionTooSmall)?;
        let pixels = display
            .css_rect_to_pixels(clipped)
            .ok_or(PickError::SelectionTooSmall)?;

        let element = match (request.action, snapshot.ticket.source) {
            (ConfirmAction::Area, PickSource::WindowArea) => {
                return area_on_window(display.css_rect_to_desktop(clipped), snapshot)
                    .map(Confirmed::Area);
            }
            (ConfirmAction::Area, _) | (_, PickSource::WindowArea) => {
                return Err(PickError::Forbidden);
            }
            (ConfirmAction::Image, _) => None,
            (ConfirmAction::ElementRef, _) => {
                Some(Box::new(self.resolve_reference(request, snapshot).await?))
            }
        };

        let frame = snapshot.frozen.frame.clone();
        let image = tokio::task::spawn_blocking(move || frame.crop(pixels))
            .await
            .map_err(|error| PickError::capture_failed(format!("crop task: {error}")))??;
        Ok(Confirmed::Image(image, pixels, element))
    }

    async fn resolve_reference(
        &self,
        request: &ConfirmRequest,
        snapshot: &session::SessionSnapshot,
    ) -> Result<DesktopElementReference, PickError> {
        let display = &snapshot.frozen.display;
        let (Some(anchor), Some(target), Some(expected)) =
            (request.anchor, request.target, request.expected)
        else {
            return Err(PickError::NoTarget);
        };
        let point = display.css_to_desktop(anchor);
        let window = window_at(&snapshot.frozen.windows, point)
            .filter(|window| window.selectable)
            .cloned()
            .ok_or(PickError::NoTarget)?;
        if !snapshot.frozen.element_snap && target == ConfirmTarget::Element {
            return Err(PickError::NoTarget);
        }
        let probe = self
            .probe()
            .ok_or_else(|| PickError::capture_failed("the element probe is not running"))?;
        let want_window = target == ConfirmTarget::Window;
        let reference = probe.reference(window.clone(), point, want_window).await?;
        let expected = display.css_rect_to_desktop(expected);
        let live = if want_window {
            reference.bounds
        } else {
            geometry::intersect(reference.bounds, window.bounds).unwrap_or(reference.bounds)
        };
        if !rects_within(live, expected, TARGET_MOVE_TOLERANCE) {
            return Err(PickError::TargetChanged);
        }
        Ok(reference)
    }

    /// Run the desktop's interactive screenshot portal (Linux Wayland) for a
    /// reserved slot, storing the confirmed image directly into the take-once
    /// result store. Cancelling the session via [`Self::cancel`] or
    /// [`Self::cancel_any`] closes the portal request cleanly.
    pub async fn capture_portal(&self, ticket: &Ticket) -> Result<PortalOutcome, PickError> {
        self.capture_portal_with(ticket, platform::capture_portal)
            .await
    }

    async fn capture_portal_with<F, Fut>(
        &self,
        ticket: &Ticket,
        run_portal: F,
    ) -> Result<PortalOutcome, PickError>
    where
        F: FnOnce(tokio::sync::watch::Receiver<bool>) -> Fut,
        Fut: std::future::Future<Output = Result<PortalCapture, PickError>>,
    {
        if !self.rollout().enabled {
            self.cancel(&ticket.session_id);
            return Err(PickError::Disabled);
        }
        // Hold `active_portal_cancel` across BOTH the session check and cancel-handle
        // registration so `cancel`/`cancel_any` cannot interleave between them and
        // let a cancelled session still launch the Wayland screenshot portal.
        let rx = {
            let mut active = self.active_portal_cancel.lock();
            match self.store.current() {
                Some(current)
                    if current.session_id == ticket.session_id
                        && current.generation == ticket.generation => {}
                _ => return Err(PickError::Stale),
            }
            let (tx, rx) = tokio::sync::watch::channel(false);
            *active = Some((ticket.session_id.clone(), ticket.generation, tx));
            rx
        };
        struct ClearPortalCancel<'a> {
            slot: &'a parking_lot::Mutex<Option<(String, u64, tokio::sync::watch::Sender<bool>)>>,
            session_id: String,
            generation: u64,
        }
        impl Drop for ClearPortalCancel<'_> {
            fn drop(&mut self) {
                let mut active = self.slot.lock();
                if active
                    .as_ref()
                    .is_some_and(|(id, gen, _)| id == &self.session_id && *gen == self.generation)
                {
                    *active = None;
                }
            }
        }
        let _clear_guard = ClearPortalCancel {
            slot: &self.active_portal_cancel,
            session_id: ticket.session_id.clone(),
            generation: ticket.generation,
        };
        if *rx.borrow() {
            self.cancel(&ticket.session_id);
            return Ok(PortalOutcome::Cancelled);
        }
        let outcome = run_portal(rx).await;
        drop(_clear_guard);
        match outcome {
            Ok(PortalCapture::Image(image)) => {
                if !self.rollout().enabled {
                    self.cancel(&ticket.session_id);
                    return Err(PickError::Disabled);
                }
                let rect = geometry::PixelRect {
                    x: 0,
                    y: 0,
                    width: image.width,
                    height: image.height,
                };
                let meta = self.store.finish_direct(
                    ticket,
                    image,
                    "wayland-portal".into(),
                    rect,
                    chrono::Utc::now().timestamp_millis(),
                    Instant::now(),
                )?;
                Ok(PortalOutcome::Completed(Box::new(meta)))
            }
            Ok(PortalCapture::Cancelled) => {
                self.cancel(&ticket.session_id);
                Ok(PortalOutcome::Cancelled)
            }
            Err(error) => {
                self.cancel(&ticket.session_id);
                Err(error)
            }
        }
    }

    /// Cancel a session by id. Idempotent.
    pub fn cancel(&self, session_id: &str) -> CancelOutcome {
        let mut active = self.active_portal_cancel.lock();
        let outcome = self.store.cancel(session_id);
        if let Some((_, _, tx)) = active.take_if(|(id, _, _)| id == session_id) {
            let _ = tx.send(true);
        }
        outcome
    }

    /// Cancel whatever is live. Used by the kill switch, an account change and
    /// shutdown — paths that do not know the session id.
    pub fn cancel_any(&self) -> Option<Ticket> {
        let mut active = self.active_portal_cancel.lock();
        let outcome = self.store.cancel_any();
        if let Some((_, _, tx)) = active.take() {
            let _ = tx.send(true);
        }
        outcome
    }

    pub fn result_meta(
        &self,
        result_id: &str,
        account_epoch: u64,
    ) -> Result<ResultMeta, PickError> {
        self.store
            .result_meta(result_id, account_epoch, Instant::now())
    }

    pub fn pending_results(&self, account_epoch: u64) -> Vec<ResultMeta> {
        self.store.pending_results(account_epoch, Instant::now())
    }

    pub fn take_image(
        &self,
        result_id: &str,
        account_epoch: u64,
    ) -> Result<EncodedImage, PickError> {
        self.store
            .take_image(result_id, account_epoch, Instant::now())
    }

    pub fn revoke_results(&self) -> usize {
        self.store.revoke_results()
    }
}

enum Confirmed {
    Image(
        EncodedImage,
        geometry::PixelRect,
        Option<Box<DesktopElementReference>>,
    ),
    Area(WindowAreaPick),
}

fn area_on_window(
    selection: crate::automation::types::Rect,
    snapshot: &session::SessionSnapshot,
) -> Result<WindowAreaPick, PickError> {
    let middle = DesktopPoint {
        x: f64::from(selection.x) + f64::from(selection.width) / 2.0,
        y: f64::from(selection.y) + f64::from(selection.height) / 2.0,
    };
    let window = window_at(&snapshot.frozen.windows, middle)
        .filter(|window| window.selectable)
        .ok_or(PickError::NoTarget)?;
    Ok(WindowAreaPick {
        session_id: snapshot.ticket.session_id.clone(),
        area: geometry::intersect(selection, window.bounds).ok_or(PickError::NoTarget)?,
        process_id: window.pid,
        window: window.bounds,
    })
}

fn session_view(ticket: &Ticket, display_generation: u64, frozen: &FrozenState) -> SessionView {
    let display = &frozen.display;
    let windows = frozen
        .windows
        .iter()
        .filter_map(|window| {
            let rect = display.clip_css(display.desktop_rect_to_css(window.bounds))?;
            Some(WindowView {
                id: window.id.to_string(),
                rect,
                selectable: window.selectable,
                app_name: window.app_name.clone(),
            })
        })
        .collect();
    SessionView {
        session_id: ticket.session_id.clone(),
        display_generation,
        source: ticket.source,
        display: DisplayView {
            id: display.id.clone(),
            css_width: display.css_width(),
            css_height: display.css_height(),
            pixel_width: display.pixel_width,
            pixel_height: display.pixel_height,
            desktop_bounds: display.desktop_bounds,
            css_per_desktop_unit: display.css_per_desktop_unit,
        },
        windows,
        element_snap: frozen.element_snap,
        frame_mime: frozen.frame.overlay_mime.to_string(),
    }
}

/// Helper for the platform modules: a frame from a PNG the OS already
/// encoded.
pub(crate) fn frozen_png(png: Vec<u8>, width: u32, height: u32) -> FrozenFrame {
    FrozenFrame::from_png(png, width, height)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::types::Rect;
    use geometry::WindowSnapshot;

    #[test]
    fn errors_serialize_with_a_stable_code() {
        let json = serde_json::to_value(PickError::PermissionRequired {
            permission: PickPermission::ScreenRecording,
        })
        .unwrap();
        assert_eq!(json["code"], "permissionRequired");
        assert_eq!(json["permission"], "screenRecording");
        assert_eq!(
            serde_json::to_value(PickError::TargetChanged).unwrap()["code"],
            "targetChanged"
        );
        assert_eq!(
            serde_json::to_value(PickError::Forbidden).unwrap()["code"],
            "forbidden"
        );
        assert!(!PickError::Forbidden.keeps_session());
    }

    #[test]
    fn switch_errors_serialize_with_a_stable_code_and_end_the_session() {
        assert_eq!(
            serde_json::to_value(PickError::Disabled).unwrap()["code"],
            "disabled"
        );
        let failed = serde_json::to_value(PickError::PreferencesFailed {
            message: "read-only".into(),
        })
        .unwrap();
        assert_eq!(failed["code"], "preferencesFailed");
        assert_eq!(failed["message"], "read-only");
        assert!(!PickError::Disabled.keeps_session());
    }

    fn platform(supported: bool, element_snap: bool) -> PlatformCapabilities {
        PlatformCapabilities {
            supported,
            platform: "macos".into(),
            screen_recording: PermissionState::Granted,
            accessibility: if element_snap {
                PermissionState::Granted
            } else {
                PermissionState::Missing
            },
            element_snap,
        }
    }

    fn switches(enabled: bool, element_snap: bool) -> rollout::RolloutState {
        rollout::RolloutState::new(
            rollout::RegionPickerPreferences {
                enabled: Some(enabled),
                element_snap: Some(element_snap),
            },
            rollout::Switches {
                enabled: false,
                element_snap: false,
            },
        )
    }

    #[test]
    fn the_switches_close_every_entry_point_on_a_supported_platform() {
        let off = gate(platform(true, true), switches(false, true));
        assert!(!off.supported);
        assert!(off.platform_supported, "Settings still shows the switches");
        assert!(!off.element_snap, "no control snapping without the picker");

        let on = gate(platform(true, true), switches(true, true));
        assert!(on.supported && on.platform_supported && on.element_snap);
    }

    #[test]
    fn control_snapping_has_its_own_switch_and_still_needs_the_permission() {
        let windows_only = gate(platform(true, true), switches(true, false));
        assert!(windows_only.supported);
        assert!(!windows_only.element_snap);

        let no_permission = gate(platform(true, false), switches(true, true));
        assert!(no_permission.supported);
        assert!(!no_permission.element_snap);
    }

    #[test]
    fn switches_cannot_open_a_platform_without_a_picker() {
        // Linux: dormant whatever the stored choices say.
        let linux = gate(platform(false, false), switches(true, true));
        assert!(!linux.supported);
        assert!(!linux.platform_supported);
        assert!(!linux.element_snap);
    }

    #[test]
    fn capabilities_carry_the_switch_state_for_settings() {
        let json = serde_json::to_value(gate(platform(true, true), switches(true, false))).unwrap();
        assert_eq!(json["platformSupported"], true);
        assert_eq!(json["rollout"]["enabled"], true);
        assert_eq!(json["rollout"]["elementSnap"], false);
        assert_eq!(json["rollout"]["defaults"]["enabled"], false);
        assert_eq!(json["rollout"]["preferences"]["elementSnap"], false);
    }

    #[test]
    fn a_switched_off_picker_refuses_to_start_and_turns_on_from_settings() {
        let picker = RegionPicker::with_rollout(
            rollout::PreferenceStore::in_memory(rollout::RegionPickerPreferences::default()),
            rollout::Switches {
                enabled: false,
                element_snap: false,
            },
        );
        let expected = if platform::capabilities().supported {
            PickError::Disabled
        } else {
            PickError::Unsupported
        };
        assert_eq!(picker.begin(PickSource::Shortcut, 1).unwrap_err(), expected);
        assert!(!picker.capabilities().supported);

        let caps = picker
            .set_preferences(rollout::RegionPickerPreferences {
                enabled: Some(true),
                element_snap: Some(false),
            })
            .unwrap();
        assert_eq!(caps.supported, caps.platform_supported);
        assert!(caps.rollout.enabled);
        assert!(!caps.element_snap);
        assert_eq!(caps, picker.capabilities());
    }

    #[test]
    fn nothing_is_captured_once_the_session_was_switched_off_or_cancelled() {
        let picker = RegionPicker::with_rollout(
            rollout::PreferenceStore::in_memory(rollout::RegionPickerPreferences::default()),
            rollout::Switches {
                enabled: true,
                element_snap: false,
            },
        );
        // The slot as `begin` leaves it, without its permission probes.
        let ticket = picker
            .store
            .begin(PickSource::Composer, 1, Instant::now())
            .unwrap();
        picker
            .set_preferences(rollout::RegionPickerPreferences {
                enabled: Some(false),
                element_snap: None,
            })
            .unwrap();
        // Refused before the platform capture runs, and the slot is free.
        assert_eq!(picker.freeze(&ticket).unwrap_err(), PickError::Disabled);
        assert!(picker.current().is_none());

        picker
            .set_preferences(rollout::RegionPickerPreferences::default())
            .unwrap();
        let cancelled = picker
            .store
            .begin(PickSource::Shortcut, 1, Instant::now())
            .unwrap();
        picker.store.cancel(&cancelled.session_id);
        assert_eq!(picker.freeze(&cancelled).unwrap_err(), PickError::Stale);
        // A newer session in the slot is not the cancelled one's to capture.
        let newer = picker
            .store
            .begin(PickSource::Shortcut, 1, Instant::now())
            .unwrap();
        assert_eq!(picker.freeze(&cancelled).unwrap_err(), PickError::Stale);
        assert_eq!(
            picker.current().map(|t| t.session_id),
            Some(newer.session_id)
        );
    }

    #[test]
    fn recoverable_errors_keep_the_overlay_up() {
        assert!(PickError::TargetChanged.keeps_session());
        assert!(PickError::SelectionTooSmall.keeps_session());
        assert!(!PickError::Stale.keeps_session());
        assert!(!PickError::capture_failed("x").keeps_session());
    }

    #[test]
    fn the_view_lists_only_windows_on_the_display_in_css() {
        let image = image::RgbaImage::new(200, 100);
        let frozen = FrozenState {
            display: DisplayGeometry {
                id: "d".into(),
                desktop_bounds: Rect {
                    x: 100,
                    y: 0,
                    width: 200,
                    height: 100,
                },
                css_per_desktop_unit: 0.5,
                pixel_width: 200,
                pixel_height: 100,
            },
            windows: vec![
                WindowSnapshot {
                    id: 7,
                    pid: 1,
                    app_name: Some("Notes".into()),
                    bundle_id: None,
                    title: Some("secret title".into()),
                    bounds: Rect {
                        x: 150,
                        y: 10,
                        width: 100,
                        height: 50,
                    },
                    selectable: true,
                },
                WindowSnapshot {
                    id: 8,
                    pid: 1,
                    app_name: None,
                    bundle_id: None,
                    title: None,
                    bounds: Rect {
                        x: -500,
                        y: 0,
                        width: 100,
                        height: 100,
                    },
                    selectable: true,
                },
            ],
            frame: FrozenFrame::from_rgba(image),
            element_snap: false,
            frozen_at: Instant::now(),
        };
        let ticket = Ticket {
            session_id: "s".into(),
            generation: 1,
            source: PickSource::Shortcut,
            account_epoch: 0,
        };
        let view = session_view(&ticket, 1, &frozen);
        assert_eq!(view.windows.len(), 1);
        assert_eq!(view.windows[0].id, "7");
        assert_eq!(
            view.windows[0].rect,
            CssRect {
                x: 25.0,
                y: 5.0,
                width: 50.0,
                height: 25.0
            }
        );
        assert_eq!(view.display.css_width, 100.0);
        let json = serde_json::to_string(&view).unwrap();
        assert!(!json.contains("secret title"));
    }

    #[test]
    fn hover_replies_are_tagged() {
        let reply = HoverReply::None {
            seq: 3,
            display_generation: 1,
        };
        let json = serde_json::to_value(reply).unwrap();
        assert_eq!(json["kind"], "none");
        assert_eq!(json["displayGeneration"], 1);
    }

    /// A picker showing one 400 x 300 window at (100, 50), under one of
    /// Cognia's own at the top left.
    fn selecting(source: PickSource) -> (RegionPicker, Ticket) {
        let picker = RegionPicker::with_rollout(
            rollout::PreferenceStore::in_memory(rollout::RegionPickerPreferences::default()),
            rollout::Switches {
                enabled: true,
                element_snap: false,
            },
        );
        let window = |pid, bounds, selectable| WindowSnapshot {
            id: u64::from(pid),
            pid,
            app_name: None,
            bundle_id: None,
            title: None,
            bounds,
            selectable,
        };
        let ticket = picker.store.begin(source, 11, Instant::now()).unwrap();
        let frozen = FrozenState {
            display: DisplayGeometry {
                id: "1".into(),
                desktop_bounds: rect(0, 0, 800, 600),
                css_per_desktop_unit: 1.0,
                pixel_width: 800,
                pixel_height: 600,
            },
            windows: vec![
                window(1, rect(0, 0, 90, 40), false),
                window(7, rect(100, 50, 400, 300), true),
            ],
            frame: FrozenFrame::from_rgba(image::RgbaImage::new(800, 600)),
            element_snap: false,
            frozen_at: Instant::now(),
        };
        picker.store.install(&ticket, frozen).unwrap();
        (picker, ticket)
    }

    fn rect(x: i32, y: i32, width: i32, height: i32) -> crate::automation::types::Rect {
        crate::automation::types::Rect {
            x,
            y,
            width,
            height,
        }
    }

    async fn confirm(
        picker: &RegionPicker,
        ticket: &Ticket,
        action: ConfirmAction,
        (x, y, width, height): (f64, f64, f64, f64),
    ) -> Result<Picked, PickError> {
        let request = ConfirmRequest {
            session_id: ticket.session_id.clone(),
            display_generation: 1,
            action,
            rect: CssRect {
                x,
                y,
                width,
                height,
            },
            anchor: None,
            target: None,
            expected: None,
        };
        picker.confirm(request, 11).await
    }

    #[tokio::test]
    async fn an_area_is_a_position_on_the_window_under_it_and_leaves_no_image() {
        let (picker, ticket) = selecting(PickSource::WindowArea);
        // Reaches 20 units past the left edge, which is not part of the window.
        let picked = confirm(
            &picker,
            &ticket,
            ConfirmAction::Area,
            (80.0, 200.0, 120.0, 40.0),
        )
        .await
        .unwrap();
        assert_eq!(
            picked,
            Picked::Area(WindowAreaPick {
                session_id: ticket.session_id.clone(),
                area: rect(100, 200, 100, 40),
                process_id: 7,
                window: rect(100, 50, 400, 300),
            })
        );
        assert!(picker.current().is_none());
        assert!(picker.pending_results(11).is_empty());
    }

    #[tokio::test]
    async fn an_area_off_every_other_window_can_be_framed_again() {
        let (picker, ticket) = selecting(PickSource::WindowArea);
        for at in [(600.0, 400.0, 50.0, 50.0), (10.0, 10.0, 40.0, 20.0)] {
            assert_eq!(
                confirm(&picker, &ticket, ConfirmAction::Area, at).await,
                Err(PickError::NoTarget)
            );
        }
        let inside = (120.0, 60.0, 40.0, 20.0);
        assert!(confirm(&picker, &ticket, ConfirmAction::Area, inside)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn only_a_session_for_an_area_ends_with_one() {
        let at = (120.0, 60.0, 40.0, 20.0);
        for (source, action) in [
            (PickSource::WindowArea, ConfirmAction::Image),
            (PickSource::WindowArea, ConfirmAction::ElementRef),
            (PickSource::Composer, ConfirmAction::Area),
        ] {
            let (picker, ticket) = selecting(source);
            assert_eq!(
                confirm(&picker, &ticket, action, at).await,
                Err(PickError::Forbidden)
            );
            assert!(picker.current().is_none());
        }
        let (picker, ticket) = selecting(PickSource::Composer);
        let picked = confirm(&picker, &ticket, ConfirmAction::Image, at)
            .await
            .unwrap();
        assert!(matches!(picked, Picked::Image(meta) if (meta.width, meta.height) == (40, 20)));
    }

    #[tokio::test]
    async fn portal_capture_delivers_image_handles_user_cancel_and_honours_external_cancel() {
        let picker = RegionPicker::with_rollout(
            rollout::PreferenceStore::in_memory(rollout::RegionPickerPreferences::default()),
            rollout::Switches {
                enabled: true,
                element_snap: false,
            },
        );
        // 1. Successful portal screenshot stores a take-once result directly.
        let ticket = picker
            .store
            .begin(PickSource::Composer, 11, Instant::now())
            .unwrap();
        let outcome = picker
            .capture_portal_with(&ticket, |_| async {
                Ok(PortalCapture::Image(EncodedImage {
                    bytes: vec![1, 2, 3, 4],
                    mime: "image/png",
                    width: 64,
                    height: 32,
                }))
            })
            .await
            .unwrap();
        let PortalOutcome::Completed(meta) = outcome else {
            panic!("expected Completed, got {outcome:?}");
        };
        assert_eq!(meta.display_id, "wayland-portal");
        assert_eq!((meta.width, meta.height), (64, 32));
        assert_eq!(
            picker.take_image(&meta.result_id, 11).unwrap().bytes,
            vec![1, 2, 3, 4]
        );
        assert!(picker.current().is_none());

        // 2. Portal cancellation frees the slot cleanly without an error.
        let ticket = picker
            .store
            .begin(PickSource::Shortcut, 11, Instant::now())
            .unwrap();
        let cancelled = picker
            .capture_portal_with(&ticket, |_| async { Ok(PortalCapture::Cancelled) })
            .await
            .unwrap();
        assert_eq!(cancelled, PortalOutcome::Cancelled);
        assert!(picker.current().is_none());

        // 3. External cancel (e.g. kill switch) wakes the waiting portal receiver.
        let picker = Arc::new(picker);
        let ticket = picker
            .store
            .begin(PickSource::Shortcut, 11, Instant::now())
            .unwrap();
        let picker_for_task = Arc::clone(&picker);
        let ticket_for_task = ticket.clone();
        let started = Arc::new(tokio::sync::Notify::new());
        let started_for_task = Arc::clone(&started);
        let handle = tokio::spawn(async move {
            picker_for_task
                .capture_portal_with(&ticket_for_task, |mut rx| async move {
                    started_for_task.notify_one();
                    while !*rx.borrow() {
                        if rx.changed().await.is_err() {
                            break;
                        }
                    }
                    Ok(PortalCapture::Cancelled)
                })
                .await
        });
        started.notified().await;
        assert!(picker.cancel_any().is_some());
        assert_eq!(handle.await.unwrap().unwrap(), PortalOutcome::Cancelled);
        assert!(picker.current().is_none());

        // 4. Cancelling before portal invocation must prevent `run_portal` from launching
        //    even under concurrent lock contention.
        let ticket = picker
            .store
            .begin(PickSource::Shortcut, 11, Instant::now())
            .unwrap();
        assert!(matches!(
            picker.cancel(&ticket.session_id),
            CancelOutcome::Cancelled(_)
        ));
        let invoked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let invoked_clone = Arc::clone(&invoked);
        let stale = picker
            .capture_portal_with(&ticket, |_| async move {
                invoked_clone.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(PortalCapture::Cancelled)
            })
            .await;
        assert_eq!(stale, Err(PickError::Stale));
        assert!(!invoked.load(std::sync::atomic::Ordering::SeqCst));
    }
}

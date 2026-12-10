//! Desktop region picker (框选区域): freeze the display under the pointer,
//! let the user snap to a control or a window or drag a rectangle, and turn
//! the confirmed selection into a screenshot — and, when the selection is a
//! control or a window, a re-resolvable reference the agent can act on later.
//!
//! Design: `docs/plans/2026-11-17-cross-platform-desktop-region-picker.md`
//! (decisions D1–D13). The parts that matter here:
//!
//! - **Freeze first (D3).** The display is captured *before* the overlay
//!   appears and the overlay shows that frame, so the screenshot is the
//!   picture the user drew on, and no capture-exclusion mechanism is needed —
//!   macOS 15 stopped honouring `sharingType` for ScreenCaptureKit.
//! - **Window snapping is pure.** The window list is recorded at freeze time
//!   and hit-tested in [`geometry`]. Only the control under the pointer is a
//!   live query, on the [`probe`] thread, scoped to the window found first so
//!   it never hits the overlay itself.
//! - **One slot, take-once results (§3).** [`session::PickStore`].
//! - **Layering (D11).** Everything here is window-free. The overlay window,
//!   NSPanel conversion, focus restore and the Tauri commands live in the app
//!   shell (`src-tauri/src/capture/region_picker.rs`).
//!
//! Linux is not supported in this version: [`capabilities`] reports
//! `supported: false` and the shell hides every entry point.
//!
//! On macOS and Windows the picker and its control snapping are behind two
//! switches ([`rollout`]) that default to off until each platform passes
//! native acceptance; [`RegionPicker::capabilities`] applies them.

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

/// The picker. One per process; the shell keeps it in Tauri state.
pub struct RegionPicker {
    store: PickStore,
    probe: OnceLock<Result<ProbeWorker, String>>,
    own_pid: u32,
    preferences: rollout::PreferenceStore,
    defaults: rollout::Switches,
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
        }
    }

    /// The one gate every entry point reads (plan §6 回滚).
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
    ) -> Result<ResultMeta, PickError> {
        let snapshot = self.store.begin_confirm(&request.session_id)?;
        let ticket = snapshot.ticket.clone();
        let outcome = self.confirm_inner(&request, &snapshot, account_epoch).await;
        match outcome {
            Ok((image, rect, element)) => self.store.finish(
                &ticket,
                image,
                snapshot.frozen.display.id.clone(),
                rect,
                element,
                chrono::Utc::now().timestamp_millis(),
                Instant::now(),
            ),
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
    ) -> Result<
        (
            EncodedImage,
            geometry::PixelRect,
            Option<DesktopElementReference>,
        ),
        PickError,
    > {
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

        let element = match request.action {
            ConfirmAction::Image => None,
            ConfirmAction::ElementRef => Some(self.resolve_reference(request, snapshot).await?),
        };

        let frame = snapshot.frozen.frame.clone();
        let image = tokio::task::spawn_blocking(move || frame.crop(pixels))
            .await
            .map_err(|error| PickError::capture_failed(format!("crop task: {error}")))??;
        Ok((image, pixels, element))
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

    /// Cancel a session by id. Idempotent.
    pub fn cancel(&self, session_id: &str) -> CancelOutcome {
        self.store.cancel(session_id)
    }

    /// Cancel whatever is live (kill switch, account change, shutdown).
    pub fn cancel_any(&self) -> Option<Ticket> {
        self.store.cancel_any()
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
        // Linux (plan §4): dormant whatever the stored choices say.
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
}

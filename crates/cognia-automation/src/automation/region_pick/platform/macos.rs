//! macOS half of the region picker.
//!
//! - **Freeze:** ScreenCaptureKit captures the display under the pointer
//!   (`ax::screen_capture::capture_user_display`), before the overlay is on
//!   screen. The PNG it returns is what the overlay shows and what the
//!   selection is cropped from.
//! - **Windows:** `CGWindowListCopyWindowInfo`, front-most first. Bounds are
//!   global points with a top-left origin, the desktop space this crate uses.
//! - **Controls:** `AXUIElementCopyElementAtPosition` on the *application*
//!   element of the window found under the pointer. Scoping to the app is what
//!   keeps the answer off the overlay, which covers the whole display; the hit
//!   is then checked to belong to that very window (`AXWindow`), because an
//!   app answers for all of its windows and a background window of the same
//!   app may lie under the point too.

use std::collections::{HashMap, HashSet};

use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use core_graphics::display::CGDisplay;
use core_graphics::event::CGEvent;
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::CGRect;
use core_graphics::window::{
    create_description_from_array, create_window_list, kCGNullWindowID, kCGWindowAlpha,
    kCGWindowBounds, kCGWindowLayer, kCGWindowListExcludeDesktopElements,
    kCGWindowListOptionOnScreenOnly, kCGWindowName, kCGWindowNumber, kCGWindowOwnerName,
    kCGWindowOwnerPID,
};

use super::super::frame::FrozenFrame;
use super::super::geometry::{
    intersect, rects_within, DesktopPoint, DisplayGeometry, WindowSnapshot,
};
use super::super::pins::{LivePin, PinLookupFailure};
use super::super::probe::{ElementHit, ElementProbe};
use super::super::reference::{
    trim_reference_value, DesktopElementReference, ReferenceApp, ReferenceIdentity, ReferenceWindow,
};
use super::super::{
    frozen_png, PermissionState, PickError, PickPermission, PlatformCapabilities, PortalCapture,
};
use crate::automation::platform::ax::locator::{
    locator_for_element_in_window, resolve_locator, window_locator,
};
use crate::automation::platform::ax::raw::{self, AxElement};
use crate::automation::platform::ax::running_application_index;
use crate::automation::platform::ax::screen_capture::capture_user_display;
use crate::automation::platform::shared::element_locator::{ElementLocator, LocatorBackend};
use crate::automation::platform::shared::screen_capture::screen_capture_permitted;
use crate::automation::session::ResolvedApplication;
use crate::automation::types::{AutomationError, Rect};

/// How long one AX message may block during a hover. The pointer has moved on
/// long before a slower answer would arrive.
const HOVER_AX_TIMEOUT_SECS: f32 = 0.15;
/// At confirmation the answer matters more than speed.
const CONFIRM_AX_TIMEOUT_SECS: f32 = 0.5;
/// Desktop points within which an `AXWindow`'s frame counts as the CG
/// window's. Both report the same frame; this absorbs rounding.
const WINDOW_MATCH_TOLERANCE: f64 = 2.0;
/// Windows smaller than this per side are helper windows, not targets.
const MIN_WINDOW_SIDE: i32 = 8;
const SECURE_TEXT_FIELD: &str = "AXSecureTextField";

pub fn capabilities() -> PlatformCapabilities {
    let accessibility = raw::is_trusted();
    PlatformCapabilities {
        supported: true,
        platform: "macos".into(),
        screen_recording: if screen_capture_permitted() {
            PermissionState::Granted
        } else {
            PermissionState::Missing
        },
        accessibility: if accessibility {
            PermissionState::Granted
        } else {
            PermissionState::Missing
        },
        element_snap: accessibility,
    }
}

pub fn uses_system_portal() -> bool {
    false
}

pub async fn capture_portal(
    _cancel: tokio::sync::watch::Receiver<bool>,
) -> Result<PortalCapture, PickError> {
    Err(PickError::Unsupported)
}

pub fn cursor_position() -> Option<DesktopPoint> {
    let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState).ok()?;
    let event = CGEvent::new(source).ok()?;
    let point = event.location();
    Some(DesktopPoint {
        x: point.x,
        y: point.y,
    })
}

fn rect_contains(rect: CGRect, point: DesktopPoint) -> bool {
    point.x >= rect.origin.x
        && point.y >= rect.origin.y
        && point.x < rect.origin.x + rect.size.width
        && point.y < rect.origin.y + rect.size.height
}

pub fn freeze_display_at(point: DesktopPoint) -> Result<(DisplayGeometry, FrozenFrame), PickError> {
    if !screen_capture_permitted() {
        // Without the grant macOS hands back the wallpaper rather than an
        // error, and the user would draw on a picture of nothing.
        return Err(PickError::PermissionRequired {
            permission: PickPermission::ScreenRecording,
        });
    }
    let displays = CGDisplay::active_displays()
        .map_err(|error| PickError::capture_failed(format!("list displays: {error:?}")))?;
    let display_id = displays
        .iter()
        .copied()
        .find(|id| rect_contains(CGDisplay::new(*id).bounds(), point))
        .unwrap_or_else(|| CGDisplay::main().id);
    let capture = capture_user_display(display_id).map_err(map_capture_error)?;
    let geometry = DisplayGeometry {
        id: capture.display_id.to_string(),
        desktop_bounds: Rect {
            x: capture.logical_x.round() as i32,
            y: capture.logical_y.round() as i32,
            width: capture.logical_width.round() as i32,
            height: capture.logical_height.round() as i32,
        },
        // WKWebView lays out in points, the desktop unit on macOS.
        css_per_desktop_unit: 1.0,
        pixel_width: capture.width,
        pixel_height: capture.height,
    };
    Ok((
        geometry,
        frozen_png(capture.png, capture.width, capture.height),
    ))
}

fn map_capture_error(error: AutomationError) -> PickError {
    let message = error.to_string();
    // ScreenCaptureKit's TCC refusal ("The user declined TCCs …", -3801).
    if message.contains("TCC") || message.contains("-3801") || message.contains("declined") {
        return PickError::PermissionRequired {
            permission: PickPermission::ScreenRecording,
        };
    }
    PickError::capture_failed(message)
}

fn cf_key(raw: CFStringRef) -> CFString {
    // SAFETY: the `kCGWindow*` statics are process-lifetime CFStrings owned by
    // CoreGraphics; the get rule retains rather than adopts them.
    unsafe { CFString::wrap_under_get_rule(raw) }
}

fn dict_number(dict: &CFDictionary<CFString, CFType>, key: CFStringRef) -> Option<CFNumber> {
    dict.find(cf_key(key))?.downcast::<CFNumber>()
}

fn dict_string(dict: &CFDictionary<CFString, CFType>, key: CFStringRef) -> Option<String> {
    let value = dict.find(cf_key(key))?.downcast::<CFString>()?.to_string();
    (!value.is_empty()).then_some(value)
}

fn dict_rect(dict: &CFDictionary<CFString, CFType>, key: CFStringRef) -> Option<CGRect> {
    let bounds = dict.find(cf_key(key))?.downcast::<CFDictionary>()?;
    CGRect::from_dict_representation(&bounds)
}

/// One window description → a snapshot entry, or `None` when it is not a
/// target at all (transparent, degenerate, off this display).
fn snapshot_from_dict(
    dict: &CFDictionary<CFString, CFType>,
    display: Rect,
    own_pid: u32,
    apps: &HashMap<u32, ResolvedApplication>,
) -> Option<WindowSnapshot> {
    // SAFETY: immutable process-lifetime CFStringRef constants.
    let (number_key, pid_key, bounds_key, alpha_key, layer_key, name_key, owner_key) = unsafe {
        (
            kCGWindowNumber,
            kCGWindowOwnerPID,
            kCGWindowBounds,
            kCGWindowAlpha,
            kCGWindowLayer,
            kCGWindowName,
            kCGWindowOwnerName,
        )
    };
    let alpha = dict_number(dict, alpha_key)
        .and_then(|number| number.to_f64())
        .unwrap_or(1.0);
    if alpha <= 0.0 {
        return None;
    }
    let rect = dict_rect(dict, bounds_key)?;
    let bounds = Rect {
        x: rect.origin.x.round() as i32,
        y: rect.origin.y.round() as i32,
        width: rect.size.width.round() as i32,
        height: rect.size.height.round() as i32,
    };
    if bounds.width < MIN_WINDOW_SIDE || bounds.height < MIN_WINDOW_SIDE {
        return None;
    }
    intersect(bounds, display)?;
    let pid = dict_number(dict, pid_key)
        .and_then(|number| number.to_i64())
        .filter(|pid| *pid > 0)? as u32;
    let id = dict_number(dict, number_key)
        .and_then(|number| number.to_i64())
        .unwrap_or(0) as u64;
    let layer = dict_number(dict, layer_key)
        .and_then(|number| number.to_i64())
        .unwrap_or(0);
    let app = apps.get(&pid);
    Some(WindowSnapshot {
        id,
        pid,
        app_name: app
            .map(|app| app.display_name.clone())
            .or_else(|| dict_string(dict, owner_key)),
        bundle_id: app.and_then(|app| app.bundle_id.clone()),
        title: dict_string(dict, name_key),
        bounds,
        // Cognia's own windows (the main window, the pet, the island, the
        // overlay after a re-freeze) block the snap but are never a target.
        // Screen-saver level and above is lock-screen and shield territory.
        selectable: pid != own_pid && layer < 1000,
    })
}

pub fn list_windows(display: &DisplayGeometry, own_pid: u32) -> Vec<WindowSnapshot> {
    let Some(ids) = create_window_list(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    ) else {
        return Vec::new();
    };
    let Some(dicts) = create_description_from_array(ids) else {
        return Vec::new();
    };
    let apps = running_application_index();
    dicts
        .iter()
        .filter_map(|dict| snapshot_from_dict(&dict, display.desktop_bounds, own_pid, &apps))
        .collect()
}

/// The AX probe. Holds the set of apps whose web accessibility it has already
/// switched on, so Chromium/Electron content becomes hit-testable without
/// re-sending the attribute on every hover.
struct AxProbe {
    web_a11y_enabled: HashSet<u32>,
}

impl AxProbe {
    fn application(&mut self, pid: u32, timeout: f32) -> AxElement {
        let app = AxElement::application(pid);
        raw::set_messaging_timeout(&app, timeout);
        if self.web_a11y_enabled.insert(pid) {
            raw::activate_web_a11y(&app);
        }
        app
    }

    /// The control under `point` in exactly `window`, or `None`.
    fn hit(
        &mut self,
        window: &WindowSnapshot,
        point: DesktopPoint,
        timeout: f32,
    ) -> Option<(AxElement, AxElement)> {
        let app = self.application(window.pid, timeout);
        let element = raw::element_at_position_in(&app, point.x as f32, point.y as f32)?;
        if raw::element_pid(&element) != Some(window.pid) {
            return None;
        }
        let ax_window = raw::window_of(&element)?;
        let frame = raw::read_rect(&ax_window)?;
        if !rects_within(frame, window.bounds, WINDOW_MATCH_TOLERANCE) {
            return None;
        }
        if raw::same_element(&element, &ax_window) {
            return None;
        }
        Some((element, ax_window))
    }

    /// The `AXWindow` whose frame is this snapshot window's.
    fn ax_window(&mut self, window: &WindowSnapshot, timeout: f32) -> Option<AxElement> {
        let app = self.application(window.pid, timeout);
        let mut matches = app.windows()?.into_iter().filter(|candidate| {
            raw::read_rect(candidate)
                .is_some_and(|frame| rects_within(frame, window.bounds, WINDOW_MATCH_TOLERANCE))
        });
        let found = matches.next()?;
        // Two windows of one app on exactly the same frame cannot be told
        // apart; refusing beats pinning the wrong one.
        matches.next().is_none().then_some(found)
    }
}

/// The label a highlight shows: title, then description, then the role's own
/// description ("button"). Never the value — a hover label must not read out
/// what is typed in a field.
fn display_name(element: &AxElement) -> Option<String> {
    if element.subrole().as_deref() == Some(SECURE_TEXT_FIELD) {
        return element.role_description();
    }
    element
        .title()
        .or_else(|| element.description())
        .or_else(|| element.role_description())
}

/// The fields a reference's fingerprint covers. Title, then description,
/// for the name: the order the locator recipe records (`AxNode::name`).
/// Nothing at all for a secure text field.
fn reference_identity(element: &AxElement) -> ReferenceIdentity {
    let subrole = element.subrole();
    let secure = subrole.as_deref() == Some(SECURE_TEXT_FIELD);
    ReferenceIdentity {
        role: element.role(),
        identifier: element.identifier(),
        name: if secure {
            None
        } else {
            element.title().or_else(|| element.description())
        },
        subrole,
    }
}

/// Read a pinned reference live (`pins`). Runs on the automation worker
/// during `get_app_state`, with the same AX reads the picker used.
pub fn describe_pin(locator: &str) -> Result<LivePin, PinLookupFailure> {
    let decoded = ElementLocator::decode(locator).ok_or(PinLookupFailure::Unsupported)?;
    if decoded.backend != LocatorBackend::Macos || decoded.capture_id.is_some() {
        return Err(PinLookupFailure::Unsupported);
    }
    let element = resolve_locator(&decoded).map_err(|_| PinLookupFailure::NotFound)?;
    Ok(LivePin {
        pid: raw::element_pid(&element).unwrap_or(decoded.app.pid),
        fingerprint: reference_identity(&element).fingerprint(),
        role: element.role(),
        subrole: element.subrole(),
        identifier: element.identifier(),
        bounds: raw::read_rect(&element),
    })
}

impl ElementProbe for AxProbe {
    fn element_at(&mut self, window: &WindowSnapshot, point: DesktopPoint) -> Option<ElementHit> {
        let (element, _) = self.hit(window, point, HOVER_AX_TIMEOUT_SECS)?;
        Some(ElementHit {
            rect: raw::read_rect(&element)?,
            role: element.role(),
            name: display_name(&element),
        })
    }

    fn reference_at(
        &mut self,
        window: &WindowSnapshot,
        point: DesktopPoint,
        want_window: bool,
    ) -> Result<DesktopElementReference, PickError> {
        if !raw::is_trusted() {
            return Err(PickError::PermissionRequired {
                permission: PickPermission::Accessibility,
            });
        }
        let (target, ax_window) = if want_window {
            let ax_window = self
                .ax_window(window, CONFIRM_AX_TIMEOUT_SECS)
                .ok_or(PickError::TargetChanged)?;
            (ax_window.clone(), ax_window)
        } else {
            self.hit(window, point, CONFIRM_AX_TIMEOUT_SECS)
                .ok_or(PickError::TargetChanged)?
        };
        let bounds = raw::read_rect(&target).ok_or(PickError::TargetChanged)?;
        let app = running_application_index().remove(&window.pid);
        let bundle_id = app.as_ref().and_then(|app| app.bundle_id.clone());
        let app_name = app
            .as_ref()
            .map(|app| app.display_name.clone())
            .or_else(|| window.app_name.clone());
        let locator = if want_window {
            Some(window_locator(
                &ax_window,
                window.pid,
                app_name.as_deref(),
                bundle_id.as_deref(),
            ))
        } else {
            locator_for_element_in_window(
                &target,
                &ax_window,
                window.pid,
                app_name.as_deref(),
                bundle_id.as_deref(),
            )
        }
        .ok_or(PickError::TargetChanged)?;

        let identity = reference_identity(&target);
        let secure = identity.subrole.as_deref() == Some(SECURE_TEXT_FIELD);
        let value = if secure || want_window {
            None
        } else {
            trim_reference_value(raw::read_value_string(&target))
        };
        let fingerprint = identity.fingerprint();
        let ReferenceIdentity {
            role,
            subrole,
            identifier,
            name,
        } = identity;
        Ok(DesktopElementReference {
            platform: "macos".into(),
            app: ReferenceApp {
                pid: window.pid,
                name: app_name.clone(),
                bundle_id,
                process_name: app_name,
            },
            window: ReferenceWindow {
                title: ax_window.title(),
                class_name: None,
            },
            is_window: want_window,
            role,
            subrole,
            identifier,
            name,
            value,
            bounds,
            locator: locator.encode(),
            fingerprint,
            captured_at: chrono::Utc::now().timestamp_millis(),
        })
    }
}

pub fn new_probe() -> Box<dyn ElementProbe> {
    Box::new(AxProbe {
        web_a11y_enabled: HashSet::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds_dict(x: f64, y: f64, w: f64, h: f64) -> CFDictionary<CFString, CFType> {
        CFDictionary::from_CFType_pairs(&[
            (
                CFString::from_static_string("X"),
                CFNumber::from(x).as_CFType(),
            ),
            (
                CFString::from_static_string("Y"),
                CFNumber::from(y).as_CFType(),
            ),
            (
                CFString::from_static_string("Width"),
                CFNumber::from(w).as_CFType(),
            ),
            (
                CFString::from_static_string("Height"),
                CFNumber::from(h).as_CFType(),
            ),
        ])
    }

    fn window_dict(
        pid: i64,
        layer: i64,
        alpha: f64,
        bounds: CFDictionary<CFString, CFType>,
    ) -> CFDictionary<CFString, CFType> {
        CFDictionary::from_CFType_pairs(&[
            (
                CFString::from_static_string("kCGWindowOwnerPID"),
                CFNumber::from(pid).as_CFType(),
            ),
            (
                CFString::from_static_string("kCGWindowLayer"),
                CFNumber::from(layer).as_CFType(),
            ),
            (
                CFString::from_static_string("kCGWindowNumber"),
                CFNumber::from(42_i64).as_CFType(),
            ),
            (
                CFString::from_static_string("kCGWindowAlpha"),
                CFNumber::from(alpha).as_CFType(),
            ),
            (
                CFString::from_static_string("kCGWindowOwnerName"),
                CFString::from_static_string("Notes").as_CFType(),
            ),
            (
                CFString::from_static_string("kCGWindowBounds"),
                bounds.as_CFType(),
            ),
        ])
    }

    fn display() -> Rect {
        Rect {
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
        }
    }

    #[test]
    fn a_normal_window_becomes_a_selectable_snapshot() {
        let dict = window_dict(77, 0, 1.0, bounds_dict(10.0, 20.0, 300.0, 200.0));
        let snapshot = snapshot_from_dict(&dict, display(), 1, &HashMap::new()).unwrap();
        assert_eq!(snapshot.pid, 77);
        assert_eq!(snapshot.id, 42);
        assert_eq!(snapshot.app_name.as_deref(), Some("Notes"));
        assert_eq!(
            snapshot.bounds,
            Rect {
                x: 10,
                y: 20,
                width: 300,
                height: 200
            }
        );
        assert!(snapshot.selectable);
    }

    #[test]
    fn own_and_shield_windows_block_but_are_not_targets() {
        let own = window_dict(1, 0, 1.0, bounds_dict(0.0, 0.0, 100.0, 100.0));
        assert!(
            !snapshot_from_dict(&own, display(), 1, &HashMap::new())
                .unwrap()
                .selectable
        );
        let shield = window_dict(9, 2000, 1.0, bounds_dict(0.0, 0.0, 100.0, 100.0));
        assert!(
            !snapshot_from_dict(&shield, display(), 1, &HashMap::new())
                .unwrap()
                .selectable
        );
    }

    #[test]
    fn invisible_tiny_and_offscreen_windows_are_dropped() {
        let transparent = window_dict(9, 0, 0.0, bounds_dict(0.0, 0.0, 100.0, 100.0));
        assert!(snapshot_from_dict(&transparent, display(), 1, &HashMap::new()).is_none());
        let tiny = window_dict(9, 0, 1.0, bounds_dict(0.0, 0.0, 4.0, 100.0));
        assert!(snapshot_from_dict(&tiny, display(), 1, &HashMap::new()).is_none());
        let elsewhere = window_dict(9, 0, 1.0, bounds_dict(2000.0, 0.0, 100.0, 100.0));
        assert!(snapshot_from_dict(&elsewhere, display(), 1, &HashMap::new()).is_none());
    }

    #[test]
    fn capabilities_are_a_total_probe() {
        let caps = capabilities();
        assert!(caps.supported);
        assert_eq!(caps.platform, "macos");
        assert_eq!(
            caps.element_snap,
            caps.accessibility == PermissionState::Granted
        );
    }
}

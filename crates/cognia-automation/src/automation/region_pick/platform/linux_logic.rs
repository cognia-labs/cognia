//! Pure Linux X11 and Wayland logic for the desktop region picker.
//!
//! Kept outside `#[cfg(target_os = "linux")]` so every session-detection rule,
//! X11 window-stack filter, scale sanitizer, and XDG Desktop Portal response /
//! URI parser compiles and runs its unit tests on every host OS.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::path::PathBuf;

use super::super::geometry::{intersect, DesktopPoint, DisplayGeometry, WindowSnapshot};
use super::super::{PermissionState, PickError, PlatformCapabilities};
use crate::automation::types::Rect;

/// Windows smaller than this per side are helper/tooltip stubs, not snap targets.
pub const MIN_WINDOW_SIDE: i32 = 8;

/// X11 WM_CLASS values belonging to desktop-wallpaper / shell root surfaces
/// rather than user windows.
const DESKTOP_WINDOW_CLASSES: &[&str] = &[
    "desktop_window",
    "Desktop",
    "xfdesktop",
    "nemo-desktop",
    "pcmanfm",
    "nautilus-desktop",
];

/// Display server detected from the process environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinuxSessionKind {
    /// X11 desktop (freeze via `xcap`, window stack via `_NET_CLIENT_LIST_STACKING`,
    /// free drag and in-place confirm on Cognia's overlay window).
    X11,
    /// Wayland desktop (interactive `org.freedesktop.portal.Screenshot` request;
    /// portal returns the selected region/window image directly to `main`).
    Wayland,
    /// No graphical display session (headless / SSH / CI).
    Headless,
}

/// Classify a Linux session from `XDG_SESSION_TYPE`, `WAYLAND_DISPLAY` and
/// `DISPLAY`. Wayland wins when both Wayland and XWayland (`DISPLAY`) are set,
/// because XWayland cannot read global pointer coordinates or enumerate native
/// Wayland windows.
pub fn detect_session_kind(
    xdg_session_type: Option<&str>,
    wayland_display: Option<&str>,
    x11_display: Option<&str>,
) -> LinuxSessionKind {
    let session = xdg_session_type
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let has_wayland = wayland_display.is_some_and(|value| !value.trim().is_empty());
    let has_x11 = x11_display.is_some_and(|value| !value.trim().is_empty());

    if session.is_some_and(|kind| kind.eq_ignore_ascii_case("wayland")) || has_wayland {
        return LinuxSessionKind::Wayland;
    }
    if session.is_some_and(|kind| kind.eq_ignore_ascii_case("x11")) || has_x11 {
        return LinuxSessionKind::X11;
    }
    LinuxSessionKind::Headless
}

/// Platform capabilities for the detected Linux session.
///
/// Control-level snapping (`element_snap`) stays `false` on both X11 and
/// Wayland until AT-SPI `Component.GetAccessibleAtPoint` compatibility is
/// verified across toolkits (plan §4).
pub fn capabilities_for_session(kind: LinuxSessionKind) -> PlatformCapabilities {
    PlatformCapabilities {
        supported: matches!(kind, LinuxSessionKind::X11 | LinuxSessionKind::Wayland),
        platform: "linux".into(),
        screen_recording: PermissionState::NotRequired,
        accessibility: PermissionState::NotRequired,
        element_snap: false,
    }
}

/// Sanitize the monitor scale factor returned by `xcap`. On X11 `xcap` reads
/// `Xft.dpi` from `RESOURCE_MANAGER` and returns `Err` when the property is
/// absent; falling back to `1.0` keeps unscaled desktops working instead of
/// failing the capture.
pub fn sanitize_scale_factor(raw: Option<f32>) -> f64 {
    match raw {
        Some(scale) if scale.is_finite() && scale > 0.0 => f64::from(scale),
        _ => 1.0,
    }
}

/// Reconstruct physical X11 pixel bounds from `xcap`'s DPI-divided monitor
/// getters (`x`, `y`, `width`, `height`).
///
/// In `xcap` 0.9.8 on Linux X11, `Monitor::{x,y,width,height}` divide raw
/// XRandR physical coordinates by `scale_factor()`, whereas `capture_image()`,
/// `Window::{x,y,width,height}`, `enigo::location()`, and Tauri's Linux
/// `PhysicalPosition`/`PhysicalSize` all speak physical X11 pixels. Using the
/// exact captured image dimensions when available avoids rounding drift on
/// fractional DPI factors (F14).
pub fn xcap_monitor_physical_rect(
    scaled_x: i32,
    scaled_y: i32,
    scaled_width: u32,
    scaled_height: u32,
    scale: f64,
    captured_size: Option<(u32, u32)>,
) -> Result<Rect, PickError> {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let x = (f64::from(scaled_x) * scale).round();
    let y = (f64::from(scaled_y) * scale).round();
    if !x.is_finite()
        || !y.is_finite()
        || x < f64::from(i32::MIN)
        || x > f64::from(i32::MAX)
        || y < f64::from(i32::MIN)
        || y > f64::from(i32::MAX)
    {
        return Err(PickError::capture_failed("monitor origin overflow"));
    }
    let (width, height) = match captured_size {
        Some((pixel_width, pixel_height)) => (
            i32::try_from(pixel_width)
                .map_err(|_| PickError::capture_failed("monitor pixel width"))?,
            i32::try_from(pixel_height)
                .map_err(|_| PickError::capture_failed("monitor pixel height"))?,
        ),
        None => {
            let w = (f64::from(scaled_width) * scale).round();
            let h = (f64::from(scaled_height) * scale).round();
            if !w.is_finite()
                || !h.is_finite()
                || w < 0.0
                || h < 0.0
                || w > f64::from(i32::MAX)
                || h > f64::from(i32::MAX)
            {
                return Err(PickError::capture_failed("monitor size overflow"));
            }
            (w as i32, h as i32)
        }
    };
    Ok(Rect {
        x: x as i32,
        y: y as i32,
        width,
        height,
    })
}

/// Select the X11 monitor containing a physical pointer `point`, avoiding
/// `xcap::Monitor::from_point` which multiplies the supplied coordinates by
/// `scale_factor` a second time on Linux HiDPI (F14).
pub fn select_x11_monitor_index(
    monitors: &[(Rect, bool)],
    point: DesktopPoint,
    scale: f64,
) -> Option<usize> {
    if monitors.is_empty() {
        return None;
    }
    let contains = |rect: Rect, p: DesktopPoint| {
        p.x >= f64::from(rect.x)
            && p.y >= f64::from(rect.y)
            && p.x < f64::from(rect.x) + f64::from(rect.width)
            && p.y < f64::from(rect.y) + f64::from(rect.height)
    };
    if let Some((idx, _)) = monitors
        .iter()
        .enumerate()
        .find(|(_, (rect, _))| contains(*rect, point))
    {
        return Some(idx);
    }
    // Absorb up to `ceil(scale)` px of truncation from xcap's `(x / scale) as i32`
    // on fractional DPI multi-monitor boundaries before falling back to primary.
    let tolerance = scale.ceil().max(1.0);
    let mut best: Option<(usize, f64)> = None;
    for (idx, (rect, _)) in monitors.iter().enumerate() {
        let left = f64::from(rect.x);
        let top = f64::from(rect.y);
        let right = left + f64::from(rect.width);
        let bottom = top + f64::from(rect.height);
        let dx = if point.x < left {
            left - point.x
        } else if point.x >= right {
            point.x - right + 1.0
        } else {
            0.0
        };
        let dy = if point.y < top {
            top - point.y
        } else if point.y >= bottom {
            point.y - bottom + 1.0
        } else {
            0.0
        };
        let dist = dx.max(dy);
        if dist <= tolerance && best.is_none_or(|(_, best_dist)| dist < best_dist) {
            best = Some((idx, dist));
        }
    }
    if let Some((idx, _)) = best {
        return Some(idx);
    }
    monitors
        .iter()
        .position(|(_, is_primary)| *is_primary)
        .or(Some(0))
}

/// Construct a consistent X11 [`DisplayGeometry`] where `desktop_bounds` uses
/// physical X11 pixels (matching pointer, windows, capture image, and overlay
/// window frame) and `css_per_desktop_unit` applies the renderer DPI scale once (F14).
#[allow(clippy::too_many_arguments)]
pub fn build_x11_display_geometry(
    id: String,
    scaled_x: i32,
    scaled_y: i32,
    scaled_width: u32,
    scaled_height: u32,
    scale: f64,
    pixel_width: u32,
    pixel_height: u32,
) -> Result<DisplayGeometry, PickError> {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let desktop_bounds = xcap_monitor_physical_rect(
        scaled_x,
        scaled_y,
        scaled_width,
        scaled_height,
        scale,
        Some((pixel_width, pixel_height)),
    )?;
    Ok(DisplayGeometry {
        id,
        desktop_bounds,
        css_per_desktop_unit: 1.0 / scale,
        pixel_width,
        pixel_height,
    })
}

/// Facts collected for one X11 top-level window from `_NET_CLIENT_LIST_STACKING`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawX11Window {
    pub id: u64,
    pub pid: u32,
    pub app_name: Option<String>,
    pub title: Option<String>,
    pub bounds: Rect,
    pub minimized: bool,
}

/// Filter and normalize one X11 window for snapping on `display`.
pub fn snapshot_from_raw(raw: RawX11Window, display: Rect, own_pid: u32) -> Option<WindowSnapshot> {
    if raw.minimized {
        return None;
    }
    if raw.bounds.width < MIN_WINDOW_SIDE || raw.bounds.height < MIN_WINDOW_SIDE {
        return None;
    }
    if raw.app_name.as_deref().is_some_and(|class| {
        DESKTOP_WINDOW_CLASSES
            .iter()
            .any(|ignored| ignored.eq_ignore_ascii_case(class))
    }) {
        return None;
    }
    intersect(raw.bounds, display)?;
    Some(WindowSnapshot {
        id: raw.id,
        pid: raw.pid,
        app_name: raw.app_name.filter(|name| !name.is_empty()),
        bundle_id: None,
        title: raw.title.filter(|title| !title.is_empty()),
        bounds: raw.bounds,
        // Cognia's own windows block hits underneath them but are never snap
        // targets. `own_pid` is non-zero, so windows missing `_NET_WM_PID`
        // (pid == 0) remain selectable.
        selectable: raw.pid != own_pid,
    })
}

/// Build the predictable `org.freedesktop.portal.Request` object path before
/// invoking `Screenshot`, eliminating the signal subscription race per the
/// XDG Desktop Portal specification.
pub fn portal_request_path(unique_name: &str, handle_token: &str) -> Option<String> {
    let trimmed = unique_name.trim().trim_start_matches(':');
    if trimmed.is_empty() || handle_token.is_empty() {
        return None;
    }
    if !handle_token
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return None;
    }
    let sender = trimmed.replace('.', "_");
    Some(format!(
        "/org/freedesktop/portal/desktop/request/{sender}/{handle_token}"
    ))
}

/// Parsed `org.freedesktop.portal.Request::Response` signal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortalResponse {
    Success { uri: String },
    Cancelled,
    Error { code: u32 },
}

/// Interpret the `(response_code, results)` payload of the XDG Screenshot
/// Portal `Response` signal.
///
/// Per the spec: `0` = success (`uri` in results), `1` = user cancelled,
/// `2` = other interaction failure.
pub fn parse_portal_response(code: u32, uri: Option<String>) -> PortalResponse {
    match code {
        0 => match uri.filter(|value| !value.trim().is_empty()) {
            Some(uri) => PortalResponse::Success { uri },
            None => PortalResponse::Error { code: 2 },
        },
        1 => PortalResponse::Cancelled,
        other => PortalResponse::Error { code: other },
    }
}

/// Convert a `file://` URI returned by the XDG Screenshot Portal into a local
/// filesystem path, rejecting any non-file scheme.
pub fn file_uri_to_path(uri: &str) -> Result<PathBuf, PickError> {
    let parsed = url::Url::parse(uri)
        .map_err(|error| PickError::capture_failed(format!("invalid portal uri: {error}")))?;
    if parsed.scheme() != "file" {
        return Err(PickError::capture_failed(format!(
            "unsupported portal uri scheme: {}",
            parsed.scheme()
        )));
    }
    parsed
        .to_file_path()
        .map_err(|()| PickError::capture_failed("portal uri is not a local file path"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_detection_prefers_wayland_over_xwayland_and_handles_headless() {
        assert_eq!(
            detect_session_kind(Some("wayland"), Some("wayland-0"), Some(":0")),
            LinuxSessionKind::Wayland
        );
        assert_eq!(
            detect_session_kind(None, Some("wayland-1"), Some(":0")),
            LinuxSessionKind::Wayland
        );
        assert_eq!(
            detect_session_kind(Some("x11"), None, Some(":0")),
            LinuxSessionKind::X11
        );
        assert_eq!(
            detect_session_kind(None, Some("  "), Some(":1")),
            LinuxSessionKind::X11
        );
        assert_eq!(
            detect_session_kind(Some("tty"), None, None),
            LinuxSessionKind::Headless
        );
        assert_eq!(
            detect_session_kind(None, None, None),
            LinuxSessionKind::Headless
        );
    }

    #[test]
    fn capabilities_enable_x11_and_wayland_without_element_snap() {
        for kind in [LinuxSessionKind::X11, LinuxSessionKind::Wayland] {
            let caps = capabilities_for_session(kind);
            assert!(caps.supported);
            assert_eq!(caps.platform, "linux");
            assert_eq!(caps.screen_recording, PermissionState::NotRequired);
            assert_eq!(caps.accessibility, PermissionState::NotRequired);
            assert!(!caps.element_snap);
        }
        let headless = capabilities_for_session(LinuxSessionKind::Headless);
        assert!(!headless.supported);
        assert!(!headless.element_snap);
    }

    #[test]
    fn scale_factor_falls_back_to_one_when_missing_or_invalid() {
        assert_eq!(sanitize_scale_factor(None), 1.0);
        assert_eq!(sanitize_scale_factor(Some(0.0)), 1.0);
        assert_eq!(sanitize_scale_factor(Some(-1.5)), 1.0);
        assert_eq!(sanitize_scale_factor(Some(f32::NAN)), 1.0);
        assert_eq!(sanitize_scale_factor(Some(1.5)), 1.5);
    }

    fn display() -> Rect {
        Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }
    }

    fn raw_window(pid: u32) -> RawX11Window {
        RawX11Window {
            id: 0x2a00001,
            pid,
            app_name: Some("Firefox".into()),
            title: Some("Cognia".into()),
            bounds: Rect {
                x: 80,
                y: 40,
                width: 1000,
                height: 700,
            },
            minimized: false,
        }
    }

    #[test]
    fn x11_window_filter_keeps_visible_windows_and_blocks_own_pid() {
        let normal = snapshot_from_raw(raw_window(55), display(), 99).unwrap();
        assert_eq!(normal.id, 0x2a00001);
        assert_eq!(normal.app_name.as_deref(), Some("Firefox"));
        assert!(normal.selectable);

        let own = snapshot_from_raw(raw_window(99), display(), 99).unwrap();
        assert!(!own.selectable);

        // Windows missing `_NET_WM_PID` (pid == 0) remain snap targets.
        let unknown_pid = snapshot_from_raw(raw_window(0), display(), 99).unwrap();
        assert!(unknown_pid.selectable);
    }

    #[test]
    fn x11_window_filter_drops_minimized_desktop_tiny_and_offscreen_windows() {
        let cases = [
            RawX11Window {
                minimized: true,
                ..raw_window(55)
            },
            RawX11Window {
                app_name: Some("desktop_window".into()),
                ..raw_window(55)
            },
            RawX11Window {
                app_name: Some("Xfdesktop".into()),
                ..raw_window(55)
            },
            RawX11Window {
                bounds: Rect {
                    x: 10,
                    y: 10,
                    width: 4,
                    height: 100,
                },
                ..raw_window(55)
            },
            RawX11Window {
                bounds: Rect {
                    x: 2400,
                    y: 0,
                    width: 800,
                    height: 600,
                },
                ..raw_window(55)
            },
        ];
        for case in cases {
            assert!(
                snapshot_from_raw(case.clone(), display(), 99).is_none(),
                "{case:?}"
            );
        }
    }

    #[test]
    fn portal_request_path_formats_sender_and_rejects_bad_tokens() {
        assert_eq!(
            portal_request_path(":1.42", "cognia_pick_99").as_deref(),
            Some("/org/freedesktop/portal/desktop/request/1_42/cognia_pick_99")
        );
        assert_eq!(portal_request_path("", "tok"), None);
        assert_eq!(portal_request_path(":1.42", ""), None);
        assert_eq!(portal_request_path(":1.42", "bad/token"), None);
    }

    #[test]
    fn portal_response_maps_success_cancel_and_errors() {
        assert_eq!(
            parse_portal_response(0, Some("file:///tmp/shot.png".into())),
            PortalResponse::Success {
                uri: "file:///tmp/shot.png".into()
            }
        );
        assert_eq!(
            parse_portal_response(0, None),
            PortalResponse::Error { code: 2 }
        );
        assert_eq!(parse_portal_response(1, None), PortalResponse::Cancelled);
        assert_eq!(
            parse_portal_response(2, None),
            PortalResponse::Error { code: 2 }
        );
    }

    #[test]
    fn file_uri_to_path_decodes_local_uris_and_rejects_remote_schemes() {
        let decoded = file_uri_to_path("file:///tmp/Screenshot%20from%202026.png").unwrap();
        assert_eq!(decoded, PathBuf::from("/tmp/Screenshot from 2026.png"));
        assert!(file_uri_to_path("https://example.com/shot.png").is_err());
        assert!(file_uri_to_path("not a uri").is_err());
    }

    #[test]
    fn x11_hidpi_unifies_physical_monitor_selection_overlay_bounds_and_crop_coordinates() {
        use super::super::super::geometry::{CssRect, PixelRect};

        // Simulate a 2x HiDPI dual-monitor X11 desktop:
        // Primary:   physical (0, 0, 3840, 2160)    -> xcap reports (0, 0, 1920, 1080)
        // Secondary: physical (3840, 0, 3840, 2160) -> xcap reports (1920, 0, 1920, 1080)
        let scale = 2.0;
        let primary_phys = xcap_monitor_physical_rect(0, 0, 1920, 1080, scale, None).unwrap();
        let secondary_phys = xcap_monitor_physical_rect(1920, 0, 1920, 1080, scale, None).unwrap();
        assert_eq!(
            primary_phys,
            Rect {
                x: 0,
                y: 0,
                width: 3840,
                height: 2160
            }
        );
        assert_eq!(
            secondary_phys,
            Rect {
                x: 3840,
                y: 0,
                width: 3840,
                height: 2160
            }
        );

        // Pointer at physical (4200, 500) must pick the secondary monitor.
        let picked = select_x11_monitor_index(
            &[(primary_phys, true), (secondary_phys, false)],
            DesktopPoint { x: 4200.0, y: 500.0 },
            scale,
        );
        assert_eq!(picked, Some(1));

        // Build geometry for the secondary 4K monitor with exact captured 3840x2160 frame.
        let geom = build_x11_display_geometry(
            "hdmi-1".into(),
            1920,
            0,
            1920,
            1080,
            scale,
            3840,
            2160,
        )
        .unwrap();
        assert_eq!(geom.desktop_bounds, secondary_phys);
        assert_eq!(geom.css_width(), 1920.0);
        assert_eq!(geom.css_height(), 1080.0);
        assert_eq!(geom.pixels_per_css(), (2.0, 2.0));

        // A CSS selection on the overlay maps cleanly to 2x physical pixels (not 4x!).
        assert_eq!(
            geom.css_rect_to_pixels(CssRect {
                x: 100.0,
                y: 50.0,
                width: 200.0,
                height: 100.0,
            }),
            Some(PixelRect {
                x: 200,
                y: 100,
                width: 400,
                height: 200,
            })
        );

        // A physical X11 window on the secondary monitor snaps and projects to CSS accurately.
        let win = snapshot_from_raw(
            RawX11Window {
                bounds: Rect {
                    x: 4040,
                    y: 200,
                    width: 1000,
                    height: 600,
                },
                ..raw_window(55)
            },
            geom.desktop_bounds,
            99,
        )
        .expect("physical window inside physical monitor bounds");
        assert_eq!(
            geom.desktop_rect_to_css(win.bounds),
            CssRect {
                x: 100.0,
                y: 100.0,
                width: 500.0,
                height: 300.0,
            }
        );
    }
}

//! Pure geometry for the region picker: the three coordinate spaces a frozen
//! display is addressed in, the window hit-test over the snapshot taken at
//! freeze time, and the rules that decide whether an accessibility hit is a
//! usable control.
//!
//! The three spaces:
//!
//! - **Desktop units** — what the rest of the automation crate speaks
//!   (`platform/shared/desktop_space.rs`): logical points on macOS, physical
//!   pixels on Windows. Window bounds and accessibility rects arrive in it.
//! - **CSS pixels** — what the overlay webview speaks. The overlay covers
//!   exactly one display, so a CSS point is display-local. WKWebView lays out
//!   in points (`css = desktop − origin`); WebView2 under per-monitor DPI
//!   awareness lays out in DIPs (`css = (desktop − origin) / dpr`).
//! - **Frame pixels** — the frozen capture itself. The overlay shows the
//!   frame scaled to cover the display, so `pixels_per_css` is simply
//!   `pixel_width / css_width`.
//!
//! Everything here is pure so it is unit-tested on every host, including the
//! ones where the native half does not compile.

use serde::{Deserialize, Serialize};

use crate::automation::types::Rect;

/// A point in desktop units. `f64` because a CSS point converted back is
/// fractional on a scaled display, and rounding early moves the hit-test.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct DesktopPoint {
    pub x: f64,
    pub y: f64,
}

/// A point in the overlay's CSS pixels, display-local.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct CssPoint {
    pub x: f64,
    pub y: f64,
}

/// A rectangle in the overlay's CSS pixels, display-local.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CssRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl CssRect {
    pub fn is_finite(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
    }
}

/// A rectangle in frame pixels. Always inside the frame once produced by
/// [`DisplayGeometry::css_rect_to_pixels`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PixelRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// The smallest selection, in CSS pixels per side, that counts as a region. A
/// stray click that moved one pixel is a click, not a 1×1 screenshot.
pub const MIN_SELECTION_CSS: f64 = 4.0;

/// Desktop units a confirmed control may have moved since it was highlighted
/// before the confirmation is refused as `targetChanged`. Small enough that a
/// different control is never mistaken for the highlighted one, large enough
/// to absorb rounding between AX/UIA rects and the overlay's CSS round trip.
pub const TARGET_MOVE_TOLERANCE: f64 = 4.0;

/// Desktop units within which a control's edge counts as "the window's edge".
/// A hit whose every edge is this close to its window is the window itself.
const WINDOW_EDGE_TOLERANCE: f64 = 2.0;

/// One frozen display.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayGeometry {
    /// Platform display id: the `CGDirectDisplayID` on macOS, the monitor id
    /// on Windows. Opaque outside the platform module.
    pub id: String,
    /// The display's bounds in desktop units.
    pub desktop_bounds: Rect,
    /// CSS pixels per desktop unit: `1.0` on macOS, `1 / dpr` on Windows.
    pub css_per_desktop_unit: f64,
    /// The frozen frame's size.
    pub pixel_width: u32,
    pub pixel_height: u32,
}

impl DisplayGeometry {
    pub fn css_width(&self) -> f64 {
        f64::from(self.desktop_bounds.width) * self.css_per_desktop_unit
    }

    pub fn css_height(&self) -> f64 {
        f64::from(self.desktop_bounds.height) * self.css_per_desktop_unit
    }

    /// Frame pixels per CSS pixel, horizontally and vertically. Separate axes
    /// because a capture that came back a pixel short on one side must not
    /// skew the other.
    pub fn pixels_per_css(&self) -> (f64, f64) {
        let css_w = self.css_width();
        let css_h = self.css_height();
        let sx = if css_w > 0.0 {
            f64::from(self.pixel_width) / css_w
        } else {
            1.0
        };
        let sy = if css_h > 0.0 {
            f64::from(self.pixel_height) / css_h
        } else {
            1.0
        };
        (sx, sy)
    }

    /// Whether the geometry is usable at all: positive sizes and a finite,
    /// positive unit ratio.
    pub fn is_valid(&self) -> bool {
        self.desktop_bounds.width > 0
            && self.desktop_bounds.height > 0
            && self.pixel_width > 0
            && self.pixel_height > 0
            && self.css_per_desktop_unit.is_finite()
            && self.css_per_desktop_unit > 0.0
    }

    pub fn contains_desktop_point(&self, point: DesktopPoint) -> bool {
        rect_contains(self.desktop_bounds, point)
    }

    pub fn desktop_to_css(&self, point: DesktopPoint) -> CssPoint {
        CssPoint {
            x: (point.x - f64::from(self.desktop_bounds.x)) * self.css_per_desktop_unit,
            y: (point.y - f64::from(self.desktop_bounds.y)) * self.css_per_desktop_unit,
        }
    }

    pub fn css_to_desktop(&self, point: CssPoint) -> DesktopPoint {
        DesktopPoint {
            x: f64::from(self.desktop_bounds.x) + point.x / self.css_per_desktop_unit,
            y: f64::from(self.desktop_bounds.y) + point.y / self.css_per_desktop_unit,
        }
    }

    pub fn desktop_rect_to_css(&self, rect: Rect) -> CssRect {
        let origin = self.desktop_to_css(DesktopPoint {
            x: f64::from(rect.x),
            y: f64::from(rect.y),
        });
        CssRect {
            x: origin.x,
            y: origin.y,
            width: f64::from(rect.width) * self.css_per_desktop_unit,
            height: f64::from(rect.height) * self.css_per_desktop_unit,
        }
    }

    pub fn css_rect_to_desktop(&self, rect: CssRect) -> Rect {
        let origin = self.css_to_desktop(CssPoint {
            x: rect.x,
            y: rect.y,
        });
        let far = self.css_to_desktop(CssPoint {
            x: rect.x + rect.width,
            y: rect.y + rect.height,
        });
        Rect {
            x: origin.x.round() as i32,
            y: origin.y.round() as i32,
            width: (far.x - origin.x).round() as i32,
            height: (far.y - origin.y).round() as i32,
        }
    }

    /// Clip a CSS rect to the display. `None` when nothing is left.
    pub fn clip_css(&self, rect: CssRect) -> Option<CssRect> {
        let left = rect.x.max(0.0);
        let top = rect.y.max(0.0);
        let right = (rect.x + rect.width).min(self.css_width());
        let bottom = (rect.y + rect.height).min(self.css_height());
        (right > left && bottom > top).then_some(CssRect {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        })
    }

    /// The frame-pixel rect a CSS selection covers.
    ///
    /// The top-left edge rounds down and the bottom-right edge rounds up, so
    /// every pixel the user's outline touched is in the crop — rounding both
    /// to nearest would shave a pixel off one side of a hairline border. The
    /// result is clamped to the frame; `None` when the selection is not
    /// finite, smaller than [`MIN_SELECTION_CSS`], or misses the frame.
    pub fn css_rect_to_pixels(&self, rect: CssRect) -> Option<PixelRect> {
        if !rect.is_finite() || rect.width < MIN_SELECTION_CSS || rect.height < MIN_SELECTION_CSS {
            return None;
        }
        let (sx, sy) = self.pixels_per_css();
        let left = (rect.x * sx).floor().max(0.0);
        let top = (rect.y * sy).floor().max(0.0);
        let right = ((rect.x + rect.width) * sx)
            .ceil()
            .min(f64::from(self.pixel_width));
        let bottom = ((rect.y + rect.height) * sy)
            .ceil()
            .min(f64::from(self.pixel_height));
        if right <= left || bottom <= top {
            return None;
        }
        Some(PixelRect {
            x: left as u32,
            y: top as u32,
            width: (right - left) as u32,
            height: (bottom - top) as u32,
        })
    }
}

/// One on-screen window as it was at freeze time, front-most first in the
/// snapshot list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSnapshot {
    /// `CGWindowID` on macOS, the `HWND` value on Windows.
    pub id: u64,
    pub pid: u32,
    pub app_name: Option<String>,
    pub bundle_id: Option<String>,
    pub title: Option<String>,
    /// Visible bounds in desktop units.
    pub bounds: Rect,
    /// `false` for Cognia's own windows and the desktop itself. They still
    /// take part in the hit-test — a Cognia window covering another app must
    /// stop the snap rather than let the highlight reach through it — but a
    /// hit on one means "no target".
    pub selectable: bool,
}

/// The front-most window containing `point`, selectable or not.
pub fn window_at(windows: &[WindowSnapshot], point: DesktopPoint) -> Option<&WindowSnapshot> {
    windows
        .iter()
        .find(|window| rect_contains(window.bounds, point))
}

/// Whether a desktop rect contains a point. Half-open on the far edges, like
/// every pixel grid.
pub fn rect_contains(rect: Rect, point: DesktopPoint) -> bool {
    rect.width > 0
        && rect.height > 0
        && point.x >= f64::from(rect.x)
        && point.y >= f64::from(rect.y)
        && point.x < f64::from(rect.x) + f64::from(rect.width)
        && point.y < f64::from(rect.y) + f64::from(rect.height)
}

/// Intersection of two desktop rects, `None` when they do not overlap.
pub fn intersect(a: Rect, b: Rect) -> Option<Rect> {
    let left = a.x.max(b.x);
    let top = a.y.max(b.y);
    let right = (a.x.saturating_add(a.width)).min(b.x.saturating_add(b.width));
    let bottom = (a.y.saturating_add(a.height)).min(b.y.saturating_add(b.height));
    (right > left && bottom > top).then_some(Rect {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    })
}

/// What an accessibility hit amounts to once checked against its window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ElementRectVerdict {
    /// A control inside the window; the rect is clipped to the window.
    Element(Rect),
    /// The hit is (as good as) the window itself — highlight the window.
    Window,
    /// Not usable: empty, or not under the pointer. Fall back to the window.
    Reject,
}

/// Decide whether an accessibility hit is a usable control.
///
/// Rules, in order:
/// 1. An empty rect, or one that does not contain the pointer, is rejected —
///    AX and UIA both report stale or placeholder geometry for some nodes,
///    and a highlight that is not under the cursor is worse than none.
/// 2. The rect is clipped to its window. Scroll content and web documents
///    report their full extent, far past the visible window.
/// 3. A clipped rect whose every edge sits on the window's edge is the window.
pub fn judge_element_rect(element: Rect, window: Rect, point: DesktopPoint) -> ElementRectVerdict {
    if element.width <= 0 || element.height <= 0 || !rect_contains(element, point) {
        return ElementRectVerdict::Reject;
    }
    let Some(clipped) = intersect(element, window) else {
        return ElementRectVerdict::Reject;
    };
    if !rect_contains(clipped, point) {
        return ElementRectVerdict::Reject;
    }
    if rects_within(clipped, window, WINDOW_EDGE_TOLERANCE) {
        return ElementRectVerdict::Window;
    }
    ElementRectVerdict::Element(clipped)
}

/// Whether every edge of `a` is within `tolerance` desktop units of `b`'s.
pub fn rects_within(a: Rect, b: Rect, tolerance: f64) -> bool {
    let edges = |r: Rect| {
        (
            f64::from(r.x),
            f64::from(r.y),
            f64::from(r.x) + f64::from(r.width),
            f64::from(r.y) + f64::from(r.height),
        )
    };
    let (al, at, ar, ab) = edges(a);
    let (bl, bt, br, bb) = edges(b);
    (al - bl).abs() <= tolerance
        && (at - bt).abs() <= tolerance
        && (ar - br).abs() <= tolerance
        && (ab - bb).abs() <= tolerance
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    fn retina() -> DisplayGeometry {
        DisplayGeometry {
            id: "1".into(),
            desktop_bounds: rect(0, 0, 1440, 900),
            css_per_desktop_unit: 1.0,
            pixel_width: 2880,
            pixel_height: 1800,
        }
    }

    /// A Windows monitor at 150 % to the left of the primary: negative origin,
    /// desktop units are physical pixels, CSS is DIPs.
    fn windows_150_left() -> DisplayGeometry {
        DisplayGeometry {
            id: "2".into(),
            desktop_bounds: rect(-2880, 0, 2880, 1620),
            css_per_desktop_unit: 1.0 / 1.5,
            pixel_width: 2880,
            pixel_height: 1620,
        }
    }

    fn window(id: u64, bounds: Rect, selectable: bool) -> WindowSnapshot {
        WindowSnapshot {
            id,
            pid: id as u32,
            app_name: None,
            bundle_id: None,
            title: None,
            bounds,
            selectable,
        }
    }

    #[test]
    fn retina_css_maps_to_double_pixels() {
        let display = retina();
        assert_eq!(display.css_width(), 1440.0);
        assert_eq!(display.pixels_per_css(), (2.0, 2.0));
        let px = display
            .css_rect_to_pixels(CssRect {
                x: 10.0,
                y: 20.0,
                width: 100.0,
                height: 50.0,
            })
            .unwrap();
        assert_eq!(
            px,
            PixelRect {
                x: 20,
                y: 40,
                width: 200,
                height: 100
            }
        );
    }

    #[test]
    fn fractional_edges_round_outward() {
        let display = retina();
        let px = display
            .css_rect_to_pixels(CssRect {
                x: 10.3,
                y: 10.3,
                width: 10.1,
                height: 10.1,
            })
            .unwrap();
        // 20.6 → 20, 40.8 → 41
        assert_eq!(px.x, 20);
        assert_eq!(px.width, 21);
    }

    #[test]
    fn selection_is_clamped_to_the_frame() {
        let display = retina();
        let px = display
            .css_rect_to_pixels(CssRect {
                x: 1400.0,
                y: 880.0,
                width: 200.0,
                height: 200.0,
            })
            .unwrap();
        assert_eq!(px.x + px.width, 2880);
        assert_eq!(px.y + px.height, 1800);
    }

    #[test]
    fn tiny_or_offscreen_selections_are_refused() {
        let display = retina();
        assert!(display
            .css_rect_to_pixels(CssRect {
                x: 10.0,
                y: 10.0,
                width: 2.0,
                height: 50.0
            })
            .is_none());
        assert!(display
            .css_rect_to_pixels(CssRect {
                x: 5000.0,
                y: 10.0,
                width: 50.0,
                height: 50.0
            })
            .is_none());
        assert!(display
            .css_rect_to_pixels(CssRect {
                x: f64::NAN,
                y: 10.0,
                width: 50.0,
                height: 50.0
            })
            .is_none());
    }

    #[test]
    fn negative_origin_scaled_display_round_trips() {
        let display = windows_150_left();
        assert!((display.css_width() - 1920.0).abs() < 1e-9);
        let css = display.desktop_to_css(DesktopPoint {
            x: -1440.0,
            y: 300.0,
        });
        assert!((css.x - 960.0).abs() < 1e-9);
        assert!((css.y - 200.0).abs() < 1e-9);
        let back = display.css_to_desktop(css);
        assert!((back.x + 1440.0).abs() < 1e-9);
        assert!((back.y - 300.0).abs() < 1e-9);
        // DIPs → physical frame pixels at 1.5×.
        let px = display
            .css_rect_to_pixels(CssRect {
                x: 100.0,
                y: 100.0,
                width: 100.0,
                height: 100.0,
            })
            .unwrap();
        assert_eq!(
            px,
            PixelRect {
                x: 150,
                y: 150,
                width: 150,
                height: 150
            }
        );
    }

    #[test]
    fn desktop_rects_round_trip_through_css() {
        let display = windows_150_left();
        let original = rect(-2000, 300, 600, 450);
        let css = display.desktop_rect_to_css(original);
        assert_eq!(display.css_rect_to_desktop(css), original);
    }

    #[test]
    fn front_most_window_wins_even_when_unselectable() {
        let windows = vec![
            window(1, rect(100, 100, 200, 200), false),
            window(2, rect(0, 0, 800, 600), true),
        ];
        let hit = window_at(&windows, DesktopPoint { x: 150.0, y: 150.0 }).unwrap();
        assert_eq!(hit.id, 1);
        assert!(!hit.selectable);
        let below = window_at(&windows, DesktopPoint { x: 50.0, y: 50.0 }).unwrap();
        assert_eq!(below.id, 2);
        assert!(window_at(&windows, DesktopPoint { x: 900.0, y: 50.0 }).is_none());
    }

    #[test]
    fn far_edges_are_exclusive() {
        let r = rect(0, 0, 10, 10);
        assert!(rect_contains(r, DesktopPoint { x: 9.99, y: 0.0 }));
        assert!(!rect_contains(r, DesktopPoint { x: 10.0, y: 0.0 }));
    }

    #[test]
    fn element_rects_are_judged_against_the_window() {
        let window_rect = rect(0, 0, 800, 600);
        let point = DesktopPoint { x: 120.0, y: 120.0 };
        assert_eq!(
            judge_element_rect(rect(100, 100, 50, 30), window_rect, point),
            ElementRectVerdict::Element(rect(100, 100, 50, 30))
        );
        // A scroll view reporting its full content height is clipped.
        assert_eq!(
            judge_element_rect(rect(100, 100, 300, 5000), window_rect, point),
            ElementRectVerdict::Element(rect(100, 100, 300, 500))
        );
        // The window's own root, off by a rounding pixel, is the window.
        assert_eq!(
            judge_element_rect(rect(1, 0, 799, 601), window_rect, point),
            ElementRectVerdict::Window
        );
        // Placeholder geometry nowhere near the pointer is refused.
        assert_eq!(
            judge_element_rect(rect(400, 400, 10, 10), window_rect, point),
            ElementRectVerdict::Reject
        );
        assert_eq!(
            judge_element_rect(rect(100, 100, 0, 30), window_rect, point),
            ElementRectVerdict::Reject
        );
    }

    #[test]
    fn intersection_is_empty_for_disjoint_rects() {
        assert!(intersect(rect(0, 0, 10, 10), rect(10, 0, 10, 10)).is_none());
        assert_eq!(
            intersect(rect(0, 0, 10, 10), rect(5, 5, 10, 10)),
            Some(rect(5, 5, 5, 5))
        );
    }

    #[test]
    fn invalid_geometry_is_detected() {
        let mut display = retina();
        assert!(display.is_valid());
        display.css_per_desktop_unit = 0.0;
        assert!(!display.is_valid());
    }

    #[test]
    fn clip_css_keeps_the_part_on_the_display() {
        let display = retina();
        let clipped = display
            .clip_css(CssRect {
                x: -10.0,
                y: 890.0,
                width: 30.0,
                height: 30.0,
            })
            .unwrap();
        assert_eq!(
            clipped,
            CssRect {
                x: 0.0,
                y: 890.0,
                width: 20.0,
                height: 10.0
            }
        );
        assert!(display
            .clip_css(CssRect {
                x: 2000.0,
                y: 0.0,
                width: 10.0,
                height: 10.0
            })
            .is_none());
    }
}

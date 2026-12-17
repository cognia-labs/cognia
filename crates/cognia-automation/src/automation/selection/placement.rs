//! Selection overlay placement and hit tests in desktop coordinates.
//! Monitor discovery and window movement stay in the desktop host.

use serde::{Deserialize, Serialize};

use crate::automation::platform::shared::desktop_space::{self, DesktopMonitor};
use crate::automation::types::Rect;

const EDGE_MARGIN: i32 = 8;

/// The measured size determines which side of the selection has room.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ToolbarPlacement {
    Above,
    Below,
}

pub fn selection_placement_anchor(
    selection_bounds: Option<Rect>,
    selection_release: Option<(i32, i32)>,
    fallback_pointer: Option<(i32, i32)>,
    monitors: &[DesktopMonitor],
) -> Rect {
    let bounds = selection_release
        .map(|(x, y)| Rect {
            x,
            y,
            width: 1,
            height: 1,
        })
        .or(selection_bounds);
    desktop_space::resolve_anchor(bounds, selection_release.or(fallback_pointer), monitors)
}

/// Pure half of `toolbar_position`: one coordinate space throughout.
pub fn position_on_monitors(
    anchor: Rect,
    width: f64,
    height: f64,
    monitors: &[DesktopMonitor],
) -> (i32, i32, ToolbarPlacement) {
    let Some(monitor) = desktop_space::monitor_for(anchor, monitors) else {
        let width = width.round() as i32;
        let height = height.round() as i32;
        return (
            anchor.x + anchor.width / 2 - width / 2,
            (anchor.y - height - EDGE_MARGIN).max(EDGE_MARGIN),
            ToolbarPlacement::Above,
        );
    };
    let scale = monitor.content_scale;
    let width = desktop_space::logical_to_desktop(width, scale);
    let height = desktop_space::logical_to_desktop(height, scale);
    let margin = desktop_space::logical_to_desktop(f64::from(EDGE_MARGIN), scale);
    let anchor = desktop_space::clip_to(anchor, monitor.bounds);
    let work = monitor.work;
    clamp_toolbar_position(
        anchor.x + anchor.width / 2 - width / 2,
        anchor.y - height - margin,
        anchor,
        width,
        height,
        (work.x, work.y, work.width, work.height),
        margin,
    )
}

fn clamp_toolbar_position(
    preferred_x: i32,
    preferred_y: i32,
    anchor: Rect,
    width: i32,
    height: i32,
    work: (i32, i32, i32, i32),
    margin: i32,
) -> (i32, i32, ToolbarPlacement) {
    let (work_x, work_y, work_width, work_height) = work;
    let max_x = work_x + work_width - width - margin;
    let max_y = work_y + work_height - height - margin;
    let x = preferred_x.clamp(work_x + margin, max_x.max(work_x + margin));
    let above_fits = preferred_y >= work_y + margin;
    let (desired_y, placement) = if above_fits {
        (preferred_y, ToolbarPlacement::Above)
    } else {
        (anchor.y + anchor.height + margin, ToolbarPlacement::Below)
    };
    let y = desired_y.clamp(work_y + margin, max_y.max(work_y + margin));
    (x, y, placement)
}

/// Pure half of `point_inside_toolbar` — testable without a live window.
pub fn point_in_any_rect(origin: (i32, i32), rects: &[Rect], scale: f64, x: i32, y: i32) -> bool {
    rects
        .iter()
        .any(|rect| point_in_window_rect(origin, scale_rect(*rect, scale), x, y))
}

/// Convert a renderer-reported rect (logical CSS pixels, relative to the
/// window) into desktop units, `scale` being desktop units per CSS pixel.
fn scale_rect(rect: Rect, scale: f64) -> Rect {
    Rect {
        x: (rect.x as f64 * scale).round() as i32,
        y: (rect.y as f64 * scale).round() as i32,
        width: (rect.width as f64 * scale).round() as i32,
        height: (rect.height as f64 * scale).round() as i32,
    }
}

pub fn point_in_window_rect(origin: (i32, i32), rect: Rect, x: i32, y: i32) -> bool {
    let left = origin.0 + rect.x;
    let top = origin.1 + rect.y;
    x >= left && y >= top && x < left + rect.width && y < top + rect.height
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scaled_hit_boxes_use_half_open_bounds_on_negative_origin_displays() {
        let rects = [rect(10, 4, 40, 20)];
        assert!(point_in_any_rect((-100, -100), &rects, 1.5, -85, -94));
        assert!(!point_in_any_rect((-100, -100), &rects, 1.5, -25, -94));
        assert!(!point_in_any_rect((-100, -100), &rects, 1.5, -85, -64));
    }

    #[test]
    fn placement_prefers_above_and_clamps_horizontally() {
        let position = clamp_toolbar_position(
            -150,
            120,
            Rect {
                x: 5,
                y: 172,
                width: 20,
                height: 18,
            },
            360,
            44,
            (0, 0, 1280, 720),
            EDGE_MARGIN,
        );
        assert_eq!(position, (8, 120, ToolbarPlacement::Above));
    }

    #[test]
    fn placement_moves_below_when_top_edge_has_no_room() {
        let position = clamp_toolbar_position(
            100,
            -20,
            Rect {
                x: 260,
                y: 12,
                width: 50,
                height: 20,
            },
            360,
            44,
            (0, 0, 1280, 720),
            EDGE_MARGIN,
        );
        assert_eq!(position, (100, 40, ToolbarPlacement::Below));
    }

    #[test]
    fn a_taller_toolbar_flips_below_where_the_short_one_fit_above() {
        // Same anchor, same screen: only the measured height changes. This is
        // exactly why placement has to come back from `resize` rather than
        // being decided once at candidate time.
        let anchor = Rect {
            x: 400,
            y: 90,
            width: 60,
            height: 20,
        };
        let work = (0, 0, 1280, 720);
        let (_, _, short) =
            clamp_toolbar_position(400, 90 - 48 - 8, anchor, 200, 48, work, EDGE_MARGIN);
        let (_, _, tall) =
            clamp_toolbar_position(400, 90 - 240 - 8, anchor, 200, 240, work, EDGE_MARGIN);
        assert_eq!(short, ToolbarPlacement::Above);
        assert_eq!(tall, ToolbarPlacement::Below);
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
    fn a_retina_selection_places_the_toolbar_in_points_right_above_it() {
        // AX bounds are points. The toolbar must sit centred above them — not
        // at half the coordinates, which is where a physical-pixel placement
        // landed once tao divided it by the display's scale.
        let (x, y, placement) =
            position_on_monitors(rect(600, 400, 120, 18), 160.0, 48.0, &mac_displays());
        assert_eq!((x, y, placement), (580, 344, ToolbarPlacement::Above));
    }

    #[test]
    fn a_selection_on_the_second_display_stays_on_the_second_display() {
        let monitors = mac_displays();
        let (x, y, _) = position_on_monitors(rect(2000, 600, 120, 18), 160.0, 48.0, &monitors);
        assert_eq!((x, y), (1980, 544));
        // Near that display's right edge it clamps to *its* work area, not the
        // laptop's.
        let (x, _, _) = position_on_monitors(rect(4050, 600, 10, 18), 160.0, 48.0, &monitors);
        assert_eq!(x, 1512 + 2560 - 160 - EDGE_MARGIN);
    }

    #[test]
    fn under_the_menu_bar_the_toolbar_flips_below_the_selection() {
        let (_, y, placement) =
            position_on_monitors(rect(300, 40, 80, 18), 160.0, 48.0, &mac_displays());
        assert_eq!(placement, ToolbarPlacement::Below);
        assert_eq!(y, 40 + 18 + EDGE_MARGIN);
    }

    #[test]
    fn a_selection_taller_than_the_screen_anchors_to_its_visible_part() {
        // A selection scrolled partly above the top of the screen: placement
        // follows what is visible instead of floating off the top.
        let (_, y, placement) =
            position_on_monitors(rect(300, -2000, 400, 2300), 160.0, 48.0, &mac_displays());
        assert_eq!(placement, ToolbarPlacement::Below);
        assert_eq!(y, 300 + EDGE_MARGIN);
    }

    #[test]
    fn on_a_pixel_desktop_the_measured_size_and_margin_are_scaled() {
        // Windows at 150%: the renderer measured 160×48 CSS px, which is
        // 240×72 physical pixels; the margin scales the same way.
        let monitors = vec![DesktopMonitor::from_tao(
            rect(0, 0, 2880, 1620),
            rect(0, 0, 2880, 1560),
            1.5,
            false,
        )];
        let (x, y, placement) =
            position_on_monitors(rect(1000, 500, 200, 30), 160.0, 48.0, &monitors);
        assert_eq!(
            (x, y, placement),
            (1100 - 120, 500 - 72 - 12, ToolbarPlacement::Above)
        );
    }

    #[test]
    fn with_no_display_information_placement_still_avoids_negative_space() {
        let (x, y, placement) = position_on_monitors(rect(100, 20, 10, 10), 160.0, 48.0, &[]);
        assert_eq!(
            (x, y, placement),
            (25, EDGE_MARGIN, ToolbarPlacement::Above)
        );
    }

    #[test]
    fn hit_test_ignores_the_transparent_shadow_margin() {
        // Window at (100, 100), 240x88 logical; capsule inset by the renderer's
        // 20px shadow padding.
        let capsule = Rect {
            x: 20,
            y: 20,
            width: 200,
            height: 48,
        };
        // Inside the window but in the shadow padding — must NOT count as a hit,
        // otherwise the click is swallowed instead of dismissing the toolbar.
        assert!(!point_in_window_rect((100, 100), capsule, 105, 105));
        // Dead centre of the capsule.
        assert!(point_in_window_rect((100, 100), capsule, 220, 144));
        // Just past the capsule's right edge, still inside the window.
        assert!(!point_in_window_rect((100, 100), capsule, 321, 144));
    }

    #[test]
    fn hit_test_covers_the_open_language_list_as_well_as_the_capsule() {
        // Window at (100, 100). The list sits above the capsule with the
        // shell's 6px gap between them, and is narrower than the pill.
        let list = Rect {
            x: 40,
            y: 20,
            width: 160,
            height: 120,
        };
        let capsule = Rect {
            x: 20,
            y: 146,
            width: 200,
            height: 48,
        };
        let rects = [list, capsule];
        // Choosing a language must not read as "the user clicked away": before
        // this, the capsule-only test dismissed the candidate here, and the
        // click's own handler then failed with a stale candidate.
        assert!(point_in_any_rect((100, 100), &rects, 1.0, 200, 180));
        // …and the capsule still hits.
        assert!(point_in_any_rect((100, 100), &rects, 1.0, 200, 260));
        // The gap between the two, and the corners beside the narrower list,
        // are transparent — a bounding box would have swallowed both.
        assert!(!point_in_any_rect((100, 100), &rects, 1.0, 160, 243));
        assert!(!point_in_any_rect((100, 100), &rects, 1.0, 130, 200));
        // Still nothing outside the content.
        assert!(!point_in_any_rect((100, 100), &rects, 1.0, 105, 105));
    }

    #[test]
    fn capsule_rect_is_scaled_into_desktop_units() {
        let scaled = scale_rect(
            Rect {
                x: 20,
                y: 20,
                width: 200,
                height: 48,
            },
            2.0,
        );
        assert_eq!(scaled.x, 40);
        assert_eq!(scaled.width, 400);
        assert_eq!(scaled.height, 96);
    }

    #[test]
    fn mouse_selection_without_bounds_does_not_follow_later_pointer_movement() {
        for later_pointer in [(900, 700), (2100, 700)] {
            assert_eq!(
                selection_placement_anchor(
                    None,
                    Some((300, 200)),
                    Some(later_pointer),
                    &mac_displays()
                ),
                rect(300, 200, 1, 1)
            );
        }
    }

    #[test]
    fn keyboard_selection_prefers_accessibility_bounds_over_the_mouse() {
        assert_eq!(
            selection_placement_anchor(
                Some(rect(600, 500, 80, 18)),
                None,
                Some((300, 200)),
                &mac_displays()
            ),
            rect(600, 500, 80, 18)
        );
    }
}

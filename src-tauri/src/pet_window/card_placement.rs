//! Where the pet card goes (ADR-0273 §4, plan WP5). Pure, so the rule is
//! unit-tested on every platform rather than only smoke-tested.
//!
//! The card sits beside the figure: right of it when that fits the work area,
//! left of it otherwise, and above it when neither side has room. Beside the
//! figure its bottom lines up with the figure's feet; above it, it is centred
//! on the figure. Either way it is clamped into the work area. With the figure
//! closed, the card opens where it was last, clamped onto that display; with
//! nothing saved, at the bottom-right corner of the display.
//!
//! Everything is in desktop units (`desktop_space`: points on macOS, physical
//! pixels elsewhere), the same space as the figure's window frame and the
//! monitors' work areas.

use crate::automation::types::Rect as DesktopRect;
use crate::chat_copilot::placement::Rect;

/// Logical gap between the figure and the card.
pub(crate) const GAP: f64 = 12.0;
/// Logical margin kept from the work-area edges.
pub(crate) const MARGIN: f64 = 16.0;

/// The figure window's transparent chrome around the figure's box, in logical
/// px: the width split evenly on both sides, the height all above its head.
/// Mirrors `OVERLAY_CHROME_W` / `OVERLAY_CHROME_H` in `lib/pet/overlay-geometry.ts`
/// (a test there pins the two).
pub(crate) const FIGURE_CHROME_W: f64 = 96.0;
pub(crate) const FIGURE_CHROME_H: f64 = 160.0;

fn clamp_axis(value: f64, min: f64, max: f64) -> f64 {
    if max < min {
        min
    } else {
        value.clamp(min, max)
    }
}

/// The figure's own box inside its window frame (desktop units), given the
/// display's desktop units per logical px. A frame smaller than its chrome
/// (never produced by the figure, which always adds it) yields the frame.
pub(crate) fn figure_box(frame: DesktopRect, content_scale: f64) -> Rect {
    let scale = if content_scale.is_finite() && content_scale > 0.0 {
        content_scale
    } else {
        1.0
    };
    let width = f64::from(frame.width);
    let height = f64::from(frame.height);
    let chrome_w = FIGURE_CHROME_W * scale;
    let chrome_h = FIGURE_CHROME_H * scale;
    if width <= chrome_w || height <= chrome_h {
        return Rect {
            x: f64::from(frame.x),
            y: f64::from(frame.y),
            w: width,
            h: height,
        };
    }
    Rect {
        x: f64::from(frame.x) + chrome_w / 2.0,
        y: f64::from(frame.y) + chrome_h,
        w: width - chrome_w,
        h: height - chrome_h,
    }
}

/// Which side of the figure the card landed on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Side {
    Right,
    Left,
    Above,
}

/// Top-left for a `card` (w, h) beside the `figure` box, inside `area`.
pub(crate) fn place_beside_figure(
    figure: Rect,
    card: (f64, f64),
    area: Rect,
    gap: f64,
    margin: f64,
) -> ((f64, f64), Side) {
    let (w, h) = card;
    let min_x = area.x + margin;
    let max_x = area.right() - margin - w;
    let min_y = area.y + margin;
    let max_y = area.bottom() - margin - h;
    let right = figure.right() + gap;
    let left = figure.x - gap - w;
    // Beside the figure, the card stands on the same ground as its feet.
    let beside_y = clamp_axis(figure.bottom() - h, min_y, max_y);
    if right <= max_x {
        return ((right, beside_y), Side::Right);
    }
    if left >= min_x {
        return ((left, beside_y), Side::Left);
    }
    let centred_x = clamp_axis(figure.x + (figure.w - w) / 2.0, min_x, max_x);
    let above_y = clamp_axis(figure.y - gap - h, min_y, max_y);
    ((centred_x, above_y), Side::Above)
}

/// Top-left for a `card` opened without the figure: the saved spot clamped
/// into `area`, or the bottom-right corner when nothing is saved.
pub(crate) fn place_without_figure(
    saved: Option<(f64, f64)>,
    card: (f64, f64),
    area: Rect,
    margin: f64,
) -> (f64, f64) {
    let (w, h) = card;
    let min_x = area.x + margin;
    let max_x = area.right() - margin - w;
    let min_y = area.y + margin;
    let max_y = area.bottom() - margin - h;
    match saved {
        Some((x, y)) if x.is_finite() && y.is_finite() => {
            (clamp_axis(x, min_x, max_x), clamp_axis(y, min_y, max_y))
        }
        _ => (clamp_axis(max_x, min_x, max_x), clamp_axis(max_y, min_y, max_y)),
    }
}

/// A card size (logical px) in desktop units on a display, kept inside its
/// work area and never below the card's minimum.
pub(crate) fn fit_card(
    logical: (f64, f64),
    min_logical: (f64, f64),
    area: Rect,
    content_scale: f64,
    margin: f64,
) -> (f64, f64) {
    let scale = if content_scale.is_finite() && content_scale > 0.0 {
        content_scale
    } else {
        1.0
    };
    let max_w = (area.w - 2.0 * margin).max(1.0);
    let max_h = (area.h - 2.0 * margin).max(1.0);
    let width = (logical.0.max(min_logical.0) * scale).min(max_w);
    let height = (logical.1.max(min_logical.1) * scale).min(max_h);
    (width, height)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AREA: Rect = Rect {
        x: 0.0,
        y: 25.0,
        w: 1440.0,
        h: 875.0,
    };
    const CARD: (f64, f64) = (380.0, 560.0);

    fn figure_at(x: f64, y: f64) -> Rect {
        Rect {
            x,
            y,
            w: 256.0,
            h: 256.0,
        }
    }

    #[test]
    fn finds_the_figure_inside_its_chrome() {
        let frame = DesktopRect {
            x: 100,
            y: 200,
            width: 352,
            height: 416,
        };
        assert_eq!(
            figure_box(frame, 1.0),
            Rect {
                x: 148.0,
                y: 360.0,
                w: 256.0,
                h: 256.0
            }
        );
        // Pixels on a 2x display: the chrome is twice as wide.
        let frame = DesktopRect {
            x: 0,
            y: 0,
            width: 704,
            height: 832,
        };
        assert_eq!(
            figure_box(frame, 2.0),
            Rect {
                x: 96.0,
                y: 320.0,
                w: 512.0,
                h: 512.0
            }
        );
    }

    #[test]
    fn a_frame_without_room_for_chrome_is_its_own_box() {
        let frame = DesktopRect {
            x: 5,
            y: 6,
            width: 50,
            height: 60,
        };
        assert_eq!(
            figure_box(frame, 1.0),
            Rect {
                x: 5.0,
                y: 6.0,
                w: 50.0,
                h: 60.0
            }
        );
        assert_eq!(figure_box(frame, f64::NAN).w, 50.0);
    }

    #[test]
    fn prefers_the_right_side_with_the_cards_bottom_on_the_figures_feet() {
        let figure = figure_at(200.0, 600.0);
        let ((x, y), side) = place_beside_figure(figure, CARD, AREA, GAP, MARGIN);
        assert_eq!(side, Side::Right);
        assert_eq!(x, 200.0 + 256.0 + GAP);
        assert_eq!(y + CARD.1, 600.0 + 256.0);
    }

    #[test]
    fn flips_left_at_the_right_edge() {
        let figure = figure_at(1100.0, 600.0);
        let ((x, _), side) = place_beside_figure(figure, CARD, AREA, GAP, MARGIN);
        assert_eq!(side, Side::Left);
        assert_eq!(x, 1100.0 - GAP - CARD.0);
    }

    #[test]
    fn goes_above_when_neither_side_has_room() {
        let narrow = Rect {
            x: 0.0,
            y: 0.0,
            w: 600.0,
            h: 1200.0,
        };
        let figure = figure_at(172.0, 900.0);
        let ((x, y), side) = place_beside_figure(figure, CARD, narrow, GAP, MARGIN);
        assert_eq!(side, Side::Above);
        assert_eq!(x, 172.0 + (256.0 - CARD.0) / 2.0);
        assert_eq!(y, 900.0 - GAP - CARD.1);
    }

    #[test]
    fn keeps_the_card_inside_the_work_area() {
        // A figure near the top: the card would start above the work area.
        let figure = figure_at(200.0, 30.0);
        let ((_, y), _) = place_beside_figure(figure, CARD, AREA, GAP, MARGIN);
        assert_eq!(y, AREA.y + MARGIN);
        // A card taller than the area pins to the top margin.
        let ((_, y), _) = place_beside_figure(figure, (380.0, 5000.0), AREA, GAP, MARGIN);
        assert_eq!(y, AREA.y + MARGIN);
    }

    #[test]
    fn without_the_figure_reopens_where_it_was_or_at_the_corner() {
        assert_eq!(
            place_without_figure(Some((300.0, 200.0)), CARD, AREA, MARGIN),
            (300.0, 200.0)
        );
        // A spot from a display that is gone is pulled back onto this one.
        assert_eq!(
            place_without_figure(Some((5000.0, -400.0)), CARD, AREA, MARGIN),
            (AREA.right() - MARGIN - CARD.0, AREA.y + MARGIN)
        );
        assert_eq!(
            place_without_figure(None, CARD, AREA, MARGIN),
            (
                AREA.right() - MARGIN - CARD.0,
                AREA.bottom() - MARGIN - CARD.1
            )
        );
        assert_eq!(
            place_without_figure(Some((f64::NAN, 1.0)), CARD, AREA, MARGIN),
            place_without_figure(None, CARD, AREA, MARGIN)
        );
    }

    #[test]
    fn fits_the_card_on_its_display() {
        assert_eq!(
            fit_card((380.0, 560.0), (320.0, 420.0), AREA, 1.0, MARGIN),
            (380.0, 560.0)
        );
        assert_eq!(
            fit_card((100.0, 100.0), (320.0, 420.0), AREA, 2.0, MARGIN),
            (640.0, 840.0)
        );
        let small = Rect {
            x: 0.0,
            y: 0.0,
            w: 500.0,
            h: 400.0,
        };
        assert_eq!(
            fit_card((380.0, 560.0), (320.0, 420.0), small, 1.0, MARGIN),
            (380.0, 368.0)
        );
    }
}

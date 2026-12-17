//! Decide whether a selection drag can be read by OCR and clip it to the
//! owning window. The desktop host obtains permission and captures the image.

use super::gestures::ClickIntent;
use crate::automation::region_pick::{geometry::intersect as intersect_rect, WindowSnapshot};
use crate::automation::types::Rect;

/// Smallest drag box worth capturing, in logical pixels. Below this the region
/// cannot hold legible text and OCR would only ever return noise.
const OCR_MIN_REGION_PX: i32 = 16;
/// Breathing room around the drag box, so glyphs clipped by the exact
/// selection rectangle (descenders, italics, the last character) still land in
/// the captured image.
pub const OCR_REGION_PAD: i32 = 6;

/// Whether every condition for reading the screen is met.
///
/// Pure and all-or-nothing on purpose: this decides whether Cognia takes a
/// picture of the user's screen, so the conditions belong in one place where
/// they can be read — and tested — as a single sentence.
pub fn ocr_fallback_allowed(
    intent: ClickIntent,
    app_disabled: bool,
    secure_field: bool,
    capture_permitted: bool,
    backend_available: bool,
) -> bool {
    if app_disabled || secure_field || !capture_permitted || !backend_available {
        return false;
    }
    // Only a real drag. A click or a double-click gives no region to capture,
    // and guessing one would mean screenshotting a rectangle the user never
    // indicated.
    matches!(
        intent,
        ClickIntent::Drag { bounds }
            if bounds.width >= OCR_MIN_REGION_PX && bounds.height >= OCR_MIN_REGION_PX
    )
}

/// Grow a rect by `pad` on every side.
pub fn pad_rect(rect: Rect, pad: i32) -> Rect {
    Rect {
        x: rect.x - pad,
        y: rect.y - pad,
        width: rect.width + pad * 2,
        height: rect.height + pad * 2,
    }
}

/// True when `inner` lies completely within `outer`.
pub fn rect_contained_in(inner: Rect, outer: Rect) -> bool {
    inner.width > 0
        && inner.height > 0
        && inner.x >= outer.x
        && inner.y >= outer.y
        && inner.x.saturating_add(inner.width) <= outer.x.saturating_add(outer.width)
        && inner.y.saturating_add(inner.height) <= outer.y.saturating_add(outer.height)
}

/// Prove that a drag `bounds` lies completely inside a single unoccluded
/// on-screen window owned by `expected_pid`, and clip `OCR_REGION_PAD` to that
/// window so OCR can never read pixels from another app or floating overlay
/// and misattribute them to the foreground app (#07).
pub fn resolve_unoccluded_ocr_region(
    bounds: Rect,
    pad: i32,
    expected_pid: u32,
    windows: &[WindowSnapshot],
) -> Option<(Rect, WindowSnapshot)> {
    let mut matched_index = None;
    for (index, window) in windows.iter().enumerate() {
        if intersect_rect(bounds, window.bounds).is_none() {
            continue;
        }
        // The front-most window intersecting the drag must belong to the
        // preflighted app AND contain the entire drag rectangle.
        if window.pid != expected_pid || !rect_contained_in(bounds, window.bounds) {
            return None;
        }
        matched_index = Some(index);
        break;
    }
    let index = matched_index?;
    let target = &windows[index];
    let clipped = intersect_rect(pad_rect(bounds, pad), target.bounds)?;
    // If the 6px padding happens to touch an adjacent higher z-order window
    // (e.g. a floating overlay or status utility), fall back to the already-
    // verified unoccluded `bounds` instead of rejecting the user's valid drag (#07).
    let capture_region = if windows[..index]
        .iter()
        .any(|above| intersect_rect(clipped, above.bounds).is_some())
    {
        if windows[..index]
            .iter()
            .any(|above| intersect_rect(bounds, above.bounds).is_some())
        {
            return None;
        }
        bounds
    } else {
        clipped
    };
    Some((capture_region, target.clone()))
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

    #[test]
    fn empty_window_list_never_authorizes_a_capture() {
        assert!(resolve_unoccluded_ocr_region(rect(20, 20, 80, 22), 6, 42, &[]).is_none());
    }

    fn big_drag() -> ClickIntent {
        ClickIntent::Drag {
            bounds: Rect {
                x: 10,
                y: 10,
                width: 240,
                height: 30,
            },
        }
    }

    /// The trap this whole gate exists for. macOS does not error when the
    /// Screen Recording grant is missing — it returns the desktop with every
    /// window's contents omitted. OCR would then read the *wallpaper* and this
    /// code would hand it back as the user's selection, to be sent to a model
    /// or written into long-term memory.
    #[test]
    fn never_captures_the_screen_without_the_recording_permission() {
        assert!(!ocr_fallback_allowed(big_drag(), false, false, false, true));
    }

    #[test]
    fn ocr_fallback_requires_every_gate_at_once() {
        // All clear.
        assert!(ocr_fallback_allowed(big_drag(), false, false, true, true));
        // Flip exactly one condition at a time; each alone must veto.
        assert!(!ocr_fallback_allowed(big_drag(), true, false, true, true));
        assert!(!ocr_fallback_allowed(big_drag(), false, true, true, true));
        assert!(!ocr_fallback_allowed(big_drag(), false, false, true, false));
    }

    #[test]
    fn ocr_fallback_needs_a_real_drag_with_room_for_text() {
        // A click gives no region; guessing one would screenshot a rectangle
        // the user never indicated.
        assert!(!ocr_fallback_allowed(
            ClickIntent::Ignore,
            false,
            false,
            true,
            true
        ));
        assert!(!ocr_fallback_allowed(
            ClickIntent::MultiClick { count: 2 },
            false,
            false,
            true,
            true
        ));
        // A sliver too small to hold legible glyphs.
        let sliver = ClickIntent::Drag {
            bounds: Rect {
                x: 0,
                y: 0,
                width: 200,
                height: 4,
            },
        };
        assert!(!ocr_fallback_allowed(sliver, false, false, true, true));
    }

    #[test]
    fn the_capture_region_is_padded_around_the_drag() {
        // Glyphs clipped by the exact selection rectangle (descenders, the
        // last character) must still land inside the captured image.
        assert_eq!(
            pad_rect(
                Rect {
                    x: 20,
                    y: 30,
                    width: 100,
                    height: 16
                },
                6
            ),
            Rect {
                x: 14,
                y: 24,
                width: 112,
                height: 28
            }
        );
    }

    #[test]
    fn ocr_region_requires_single_unoccluded_window_owned_by_preflight_pid() {
        let target = WindowSnapshot {
            id: 10,
            pid: 42,
            app_name: Some("Notes".into()),
            bundle_id: None,
            title: Some("Draft".into()),
            bounds: rect(100, 100, 400, 300),
            selectable: true,
        };
        let occluder = WindowSnapshot {
            id: 20,
            pid: 99,
            app_name: Some("1Password".into()),
            bundle_id: None,
            title: Some("Vault".into()),
            bounds: rect(150, 150, 200, 120),
            selectable: true,
        };

        // Unoccluded drag inside target succeeds and clips pad to target bounds.
        let (clipped, matched) =
            resolve_unoccluded_ocr_region(rect(102, 102, 80, 20), 6, 42, &[target.clone()])
                .expect("unoccluded drag inside target window");
        assert_eq!(matched.id, 10);
        assert_eq!(clipped, rect(100, 100, 88, 28));

        // Drag overlapped by a higher z-order window fails closed (#07).
        assert!(resolve_unoccluded_ocr_region(
            rect(160, 160, 80, 20),
            6,
            42,
            &[occluder.clone(), target.clone()]
        )
        .is_none());

        // Drag spanning outside target window bounds fails closed (#07).
        assert!(
            resolve_unoccluded_ocr_region(rect(450, 150, 100, 20), 6, 42, &[target.clone()])
                .is_none()
        );

        // Drag over a window owned by a different PID fails closed (#07).
        assert!(
            resolve_unoccluded_ocr_region(rect(160, 160, 80, 20), 6, 42, &[occluder]).is_none()
        );

        // When the drag itself is unoccluded and only the 6px pad touches an
        // adjacent higher window, fall back to the unoccluded drag bounds (#07).
        let adjacent_overlay = WindowSnapshot {
            id: 30,
            pid: 77,
            app_name: Some("FloatingOverlay".into()),
            bundle_id: None,
            title: None,
            bounds: rect(182, 100, 60, 60),
            selectable: false,
        };
        let (fallback_region, matched) = resolve_unoccluded_ocr_region(
            rect(102, 102, 80, 20),
            6,
            42,
            &[adjacent_overlay, target],
        )
        .expect("unoccluded drag near floating window should fall back to unpadded bounds");
        assert_eq!(matched.id, 10);
        assert_eq!(fallback_region, rect(102, 102, 80, 20));
        // If `windows_before` captured `clipped` (100,100,88,28) and an overlay
        // entered the 6px pad mid-capture so `windows_after` shrank to `bounds`
        // (102,102,80,20), `rect_contained_in(clipped, fallback_region)` rejects it (#07).
        assert!(!rect_contained_in(clipped, fallback_region));
    }
}

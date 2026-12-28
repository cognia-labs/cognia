//! Local OCR as a *fallback* for steps accessibility could not describe.
//!
//! Two constraints shape everything here:
//!
//! - **Local only.** The trait is injected from `src-tauri`, and its
//!   implementation is restricted to the on-device backends (Apple Vision,
//!   Windows Media OCR). A cloud OCR provider is never selected automatically —
//!   sending a screenshot of whatever the user is doing to a remote service is
//!   not a fallback, it is a different product.
//! - **A bounded region, never the screen.** [`cut_region`] hands the backend a
//!   small box around the interaction and nothing else of the frame. Running OCR
//!   over a full frame would read every unrelated thing that happened to be
//!   visible.
//!
//! The trait lives here rather than in `cognia-ocr` so `cognia-automation` gains
//! no dependency on it — that edge would drag the OCR crate's model-download and
//! HTTP stack into the automation graph.

use super::journal::SafeElement;
use crate::automation::platform::shared::screenshot::crop_encoded;
use crate::automation::region_pick::geometry::intersect;
use crate::automation::types::{Point, Rect, Screenshot};

/// The largest region examined around an interaction.
pub const OCR_BOX_W: i32 = 480;
pub const OCR_BOX_H: i32 = 160;

#[async_trait::async_trait]
pub trait RegionOcr: Send + Sync {
    /// False when no on-device backend is installed. Today this is `false` on
    /// Windows, because `windows-media-ocr` is still a placeholder backend —
    /// preflight reports that honestly rather than promising a capability.
    fn available(&self) -> bool;

    /// The on-device backend ids that are actually usable, for the preflight
    /// report. Empty means the fallback is unavailable — which the setup screen
    /// states plainly rather than implying OCR that will never run.
    fn backend_ids(&self) -> Vec<String>;

    /// Extract text from an encoded image. Implementations must dispatch to a
    /// local backend and must never fall through to a network provider.
    async fn extract(&self, image_base64: String) -> Option<String>;
}

/// Should this step fall back to OCR?
///
/// Only when accessibility gave nothing an LLM could describe. A step with a
/// name or an automation id is already better described than OCR could manage,
/// and running OCR anyway would just add noise and latency.
pub fn needs_ocr(element: Option<&SafeElement>) -> bool {
    match element {
        None => true,
        Some(e) => e.is_semantically_empty(),
    }
}

/// The region to read, in desktop units, clipped to what the frame covers.
///
/// The control itself when it is small. A large one — a canvas, a whole web page
/// — is read only near the interaction. `None` means there is nothing to aim at,
/// in which case OCR is skipped rather than widened to the screen.
pub fn ocr_region(
    point: Option<Point>,
    element: Option<&SafeElement>,
    covers: Rect,
) -> Option<Rect> {
    let bounds = element
        .and_then(|e| e.bounds)
        .filter(|b| b.width > 0 && b.height > 0);
    let region = match bounds {
        Some(b) if b.width <= OCR_BOX_W && b.height <= OCR_BOX_H => b,
        _ => {
            let center = point.or_else(|| {
                bounds.map(|b| Point {
                    x: b.x + b.width / 2,
                    y: b.y + b.height / 2,
                })
            })?;
            let near = Rect {
                x: center.x - OCR_BOX_W / 2,
                y: center.y - OCR_BOX_H / 2,
                width: OCR_BOX_W,
                height: OCR_BOX_H,
            };
            match bounds {
                Some(b) => intersect(near, b)?,
                None => near,
            }
        }
    };
    intersect(region, covers)
}

/// Cut `region` out of a frame of the area `covers`. The frame has its own pixel
/// scale: twice the desktop unit on a Retina display.
pub fn cut_region(frame: &Screenshot, covers: Rect, region: Rect) -> Option<Screenshot> {
    let scale = |offset: i32, size: i32, desktop: i32, pixels: u32| {
        let ratio = f64::from(pixels) / f64::from(desktop.max(1));
        (
            (f64::from(offset) * ratio).round() as i32,
            (f64::from(size) * ratio).round() as i32,
        )
    };
    let (x, width) = scale(region.x - covers.x, region.width, covers.width, frame.width);
    let (y, height) = scale(
        region.y - covers.y,
        region.height,
        covers.height,
        frame.height,
    );
    crop_encoded(
        frame.clone(),
        Rect {
            x,
            y,
            width,
            height,
        },
    )
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(name: &str) -> SafeElement {
        SafeElement {
            name: Some(name.into()),
            ..SafeElement::default()
        }
    }

    #[test]
    fn needs_ocr_true_when_element_absent() {
        assert!(needs_ocr(None));
    }

    #[test]
    fn needs_ocr_false_when_name_present() {
        assert!(!needs_ocr(Some(&named("Submit"))));
    }

    #[test]
    fn needs_ocr_true_when_name_is_whitespace() {
        assert!(needs_ocr(Some(&named("   "))));
    }

    #[test]
    fn needs_ocr_false_when_only_an_automation_id_is_present() {
        assert!(!needs_ocr(Some(&SafeElement {
            automation_id: Some("btnOk".into()),
            ..SafeElement::default()
        })));
    }

    const DESKTOP: Rect = Rect {
        x: -2000,
        y: -2000,
        width: 8000,
        height: 8000,
    };

    fn bounded(x: i32, y: i32, width: i32, height: i32) -> SafeElement {
        SafeElement {
            bounds: Some(Rect {
                x,
                y,
                width,
                height,
            }),
            ..SafeElement::default()
        }
    }

    #[test]
    fn ocr_region_is_bounded_not_fullscreen() {
        let region = ocr_region(Some(Point { x: 1000, y: 1000 }), None, DESKTOP).unwrap();
        assert_eq!(region.width, OCR_BOX_W);
        assert_eq!(region.height, OCR_BOX_H);
        // Centred on the interaction.
        assert_eq!(region.x, 1000 - OCR_BOX_W / 2);
        assert_eq!(region.y, 1000 - OCR_BOX_H / 2);
    }

    #[test]
    fn ocr_region_prefers_the_bounds_of_a_small_control() {
        let element = bounded(10, 20, 30, 40);
        assert_eq!(
            ocr_region(Some(Point { x: 0, y: 0 }), Some(&element), DESKTOP),
            element.bounds
        );
    }

    #[test]
    fn a_control_as_large_as_the_page_is_read_near_the_interaction() {
        let page = bounded(0, 0, 3000, 2000);
        let region = ocr_region(Some(Point { x: 100, y: 900 }), Some(&page), DESKTOP).unwrap();
        assert_eq!(region.x, 0, "cut at the edge of the control");
        assert_eq!(region.width, 100 + OCR_BOX_W / 2);
        assert_eq!(region.height, OCR_BOX_H);
        // Typing has no point; the middle of the control stands in.
        let region = ocr_region(None, Some(&page), DESKTOP).unwrap();
        assert_eq!((region.width, region.height), (OCR_BOX_W, OCR_BOX_H));
    }

    #[test]
    fn ocr_region_ignores_degenerate_element_bounds() {
        let region = ocr_region(
            Some(Point { x: 500, y: 500 }),
            Some(&bounded(10, 20, 0, 0)),
            DESKTOP,
        )
        .unwrap();
        assert_eq!(region.width, OCR_BOX_W);
    }

    #[test]
    fn ocr_region_is_clipped_to_the_frame() {
        let covers = Rect {
            x: 0,
            y: 0,
            width: 100,
            height: 100,
        };
        let region = ocr_region(Some(Point { x: 50, y: 50 }), None, covers);
        assert_eq!(region, Some(covers));
        assert_eq!(
            ocr_region(Some(Point { x: 5000, y: 5000 }), None, covers),
            None
        );
    }

    #[test]
    fn ocr_region_without_a_point_or_bounds_is_none() {
        assert!(ocr_region(None, None, DESKTOP).is_none());
        assert!(ocr_region(None, Some(&named("x")), DESKTOP).is_none());
    }
}

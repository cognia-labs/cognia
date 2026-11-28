//! Linux (and any other target): the region picker is not available.
//!
//! Intentionally dormant on all three axes (CLAUDE.md rule 7): documented here
//! and on `PlatformCapabilities.supported` (surfaced as
//! `PickCapabilities.platformSupported`), every entry point and the Settings
//! switches are hidden when it is `false`, and `capabilities_report_unsupported`
//! pins it.

use super::super::frame::FrozenFrame;
use super::super::geometry::{DesktopPoint, DisplayGeometry, WindowSnapshot};
use super::super::pins::{LivePin, PinLookupFailure};
use super::super::probe::{ElementHit, ElementProbe};
use super::super::reference::DesktopElementReference;
use super::super::{PermissionState, PlatformCapabilities, PickError};

pub fn capabilities() -> PlatformCapabilities {
    PlatformCapabilities {
        supported: false,
        platform: std::env::consts::OS.to_string(),
        screen_recording: PermissionState::NotRequired,
        accessibility: PermissionState::NotRequired,
        element_snap: false,
    }
}

pub fn cursor_position() -> Option<DesktopPoint> {
    None
}

pub fn freeze_display_at(_point: DesktopPoint) -> Result<(DisplayGeometry, FrozenFrame), PickError> {
    Err(PickError::Unsupported)
}

pub fn list_windows(_display: &DisplayGeometry, _own_pid: u32) -> Vec<WindowSnapshot> {
    Vec::new()
}

pub fn describe_pin(_locator: &str) -> Result<LivePin, PinLookupFailure> {
    Err(PinLookupFailure::Unsupported)
}

struct NoProbe;

impl ElementProbe for NoProbe {
    fn element_at(&mut self, _: &WindowSnapshot, _: DesktopPoint) -> Option<ElementHit> {
        None
    }

    fn reference_at(
        &mut self,
        _: &WindowSnapshot,
        _: DesktopPoint,
        _: bool,
    ) -> Result<DesktopElementReference, PickError> {
        Err(PickError::Unsupported)
    }
}

pub fn new_probe() -> Box<dyn ElementProbe> {
    Box::new(NoProbe)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_report_unsupported() {
        let caps = capabilities();
        assert!(!caps.supported);
        assert!(!caps.element_snap);
        assert_eq!(
            freeze_display_at(DesktopPoint { x: 0.0, y: 0.0 }).unwrap_err(),
            PickError::Unsupported
        );
        assert_eq!(describe_pin("ael1:x"), Err(PinLookupFailure::Unsupported));
    }
}

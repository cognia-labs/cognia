//! What the window server says about the windows on screen.
//!
//! An accessibility element has no public window number, and a window number has
//! no accessibility element. The two meet on the process, the title and the
//! frame, so that match is made once, here, and refused when it is not unique.
use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use core_graphics::geometry::CGRect;
use core_graphics::window::{
    create_description_from_array, create_window_list, kCGNullWindowID, kCGWindowAlpha,
    kCGWindowBounds, kCGWindowIsOnscreen, kCGWindowLayer, kCGWindowListExcludeDesktopElements,
    kCGWindowListOptionAll, kCGWindowListOptionOnScreenOnly, kCGWindowName, kCGWindowNumber,
    kCGWindowOwnerPID, CGWindowID, CGWindowListOption,
};

use crate::automation::backend::FrontWindow;
use crate::automation::region_pick::geometry::{intersect, rects_within};
use crate::automation::types::{AutomationError, Rect, Result};

/// AX and the window server round the same frame differently.
const FRAME_TOLERANCE: f64 = 2.0;

pub(crate) type WindowDescription = CFDictionary<CFString, CFType>;

fn cf_key(raw: CFStringRef) -> CFString {
    // SAFETY: the `kCGWindow*` statics are process-lifetime CFStrings owned by
    // CoreGraphics; the get rule retains rather than adopts them.
    unsafe { CFString::wrap_under_get_rule(raw) }
}

pub(crate) fn dict_number(dict: &WindowDescription, key: CFStringRef) -> Option<CFNumber> {
    dict.find(cf_key(key))?.downcast::<CFNumber>()
}

pub(crate) fn dict_string(dict: &WindowDescription, key: CFStringRef) -> Option<String> {
    let value = dict.find(cf_key(key))?.downcast::<CFString>()?.to_string();
    (!value.is_empty()).then_some(value)
}

pub(crate) fn dict_rect(dict: &WindowDescription, key: CFStringRef) -> Option<Rect> {
    let bounds = dict.find(cf_key(key))?.downcast::<CFDictionary>()?;
    let rect = CGRect::from_dict_representation(&bounds)?;
    Some(Rect {
        x: rect.origin.x.round() as i32,
        y: rect.origin.y.round() as i32,
        width: rect.size.width.round() as i32,
        height: rect.size.height.round() as i32,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ServerWindow {
    pub number: u32,
    pub process_id: u32,
    /// `None` also when this process may not read other windows' titles.
    pub title: Option<String>,
    pub bounds: Rect,
    pub on_screen: bool,
    ordinary: bool,
}

fn parse(dict: &WindowDescription) -> Option<ServerWindow> {
    // SAFETY: immutable process-lifetime CFStringRef constants.
    let (number, pid, bounds, alpha, layer, name, on_screen) = unsafe {
        (
            kCGWindowNumber,
            kCGWindowOwnerPID,
            kCGWindowBounds,
            kCGWindowAlpha,
            kCGWindowLayer,
            kCGWindowName,
            kCGWindowIsOnscreen,
        )
    };
    let integer = |key| dict_number(dict, key).and_then(|value| value.to_i64());
    Some(ServerWindow {
        number: u32::try_from(integer(number)?).ok()?,
        process_id: u32::try_from(integer(pid)?).ok()?,
        title: dict_string(dict, name),
        bounds: dict_rect(dict, bounds)?,
        // The key is only there for windows that are on screen.
        on_screen: dict.find(cf_key(on_screen)).is_some(),
        ordinary: integer(layer) == Some(0)
            && dict_number(dict, alpha)
                .and_then(|value| value.to_f64())
                .unwrap_or(1.0)
                > 0.0,
    })
}

/// One window by number, without listing the others.
pub(super) fn window(number: u32) -> Option<ServerWindow> {
    let numbers = CFArray::<usize>::from_copyable(&[number as usize]);
    // SAFETY: the array holds pointer-sized window numbers, which is the layout
    // `CGWindowListCreateDescriptionFromArray` reads.
    let numbers =
        unsafe { CFArray::<CGWindowID>::wrap_under_get_rule(numbers.as_concrete_TypeRef()) };
    create_description_from_array(numbers)?
        .iter()
        .find_map(|dict| parse(&dict).filter(|window| window.number == number))
}

/// The ordinary windows of a process.
fn windows_of(process_id: u32, which: CGWindowListOption) -> Vec<ServerWindow> {
    create_window_list(which | kCGWindowListExcludeDesktopElements, kCGNullWindowID)
        .and_then(create_description_from_array)
        .map(|dicts| {
            dicts
                .iter()
                .filter_map(|dict| parse(&dict))
                .filter(|window| window.process_id == process_id && window.ordinary)
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn front_window(process_id: u32) -> Result<FrontWindow> {
    // Only this list is ordered front to back.
    windows_of(process_id, kCGWindowListOptionOnScreenOnly)
        .into_iter()
        .next()
        .map(|window| FrontWindow {
            id: u64::from(window.number),
            title: window.title,
        })
        .ok_or(AutomationError::ElementNotFound)
}

/// The number of the window an accessibility element describes.
pub(super) fn number_of(process_id: u32, title: Option<&str>, frame: Rect) -> Result<u32> {
    only_match(
        &windows_of(process_id, kCGWindowListOptionAll),
        title,
        frame,
    )
}

fn only_match(windows: &[ServerWindow], title: Option<&str>, frame: Rect) -> Result<u32> {
    let matches: Vec<_> = windows
        .iter()
        .filter(|window| rects_within(window.bounds, frame, FRAME_TOLERANCE))
        .filter(|window| match (title, window.title.as_deref()) {
            (Some(wanted), Some(found)) => wanted == found,
            _ => true,
        })
        .collect();
    // A window on another space can share a frame with the one on screen.
    let on_screen: Vec<_> = matches.iter().filter(|window| window.on_screen).collect();
    match (on_screen.as_slice(), matches.as_slice()) {
        ([window], _) => Ok(window.number),
        ([], [window]) => Ok(window.number),
        _ => Err(AutomationError::StaleElement),
    }
}

/// The display that shows most of a window, as the capture reports it.
pub(super) fn display_for(bounds: Rect) -> Result<(String, f64)> {
    let failed = |error: xcap::XCapError| AutomationError::BackendError {
        message: error.to_string(),
    };
    let mut best = None;
    for monitor in xcap::Monitor::all().map_err(failed)? {
        let display = Rect {
            x: monitor.x().map_err(failed)?,
            y: monitor.y().map_err(failed)?,
            width: i32::try_from(monitor.width().map_err(failed)?).unwrap_or(i32::MAX),
            height: i32::try_from(monitor.height().map_err(failed)?).unwrap_or(i32::MAX),
        };
        let shared = intersect(bounds, display)
            .map_or(0, |part| i64::from(part.width) * i64::from(part.height));
        if shared > best.as_ref().map_or(0, |(area, _)| *area) {
            best = Some((shared, monitor));
        }
    }
    let (_, monitor) = best.ok_or(AutomationError::StaleElement)?;
    Ok((
        monitor.id().map_err(failed)?.to_string(),
        f64::from(monitor.scale_factor().map_err(failed)?),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FRAME: Rect = Rect {
        x: 60,
        y: 100,
        width: 600,
        height: 400,
    };

    fn on_screen(number: u32, title: &str) -> ServerWindow {
        ServerWindow {
            number,
            process_id: 42,
            title: Some(title.into()),
            bounds: FRAME,
            on_screen: true,
            ordinary: true,
        }
    }

    #[test]
    fn a_window_is_named_by_title_and_frame() {
        let moved = Rect { x: 61, ..FRAME };
        let windows = [
            on_screen(1, "Draft"),
            on_screen(2, "Notes"),
            ServerWindow {
                bounds: Rect { y: 300, ..FRAME },
                ..on_screen(3, "Notes")
            },
        ];
        assert_eq!(only_match(&windows, Some("Notes"), FRAME).unwrap(), 2);
        assert_eq!(only_match(&windows, Some("Notes"), moved).unwrap(), 2);
        assert!(only_match(&windows, Some("Other"), FRAME).is_err());
    }

    #[test]
    fn two_windows_that_look_the_same_are_refused_not_guessed() {
        let twins = [on_screen(1, "Untitled"), on_screen(2, "Untitled")];
        assert!(matches!(
            only_match(&twins, Some("Untitled"), FRAME),
            Err(AutomationError::StaleElement)
        ));
        // A title that cannot be read rules nothing out.
        let unnamed = [
            on_screen(1, "Untitled"),
            ServerWindow {
                title: None,
                ..on_screen(2, "")
            },
        ];
        assert!(only_match(&unnamed, Some("Untitled"), FRAME).is_err());
    }

    #[test]
    fn a_hidden_twin_gives_way_to_the_window_on_screen() {
        let hidden = ServerWindow {
            on_screen: false,
            ..on_screen(1, "Draft")
        };
        let windows = [hidden.clone(), on_screen(2, "Draft")];
        assert_eq!(only_match(&windows, Some("Draft"), FRAME).unwrap(), 2);
        assert_eq!(only_match(&[hidden], Some("Draft"), FRAME).unwrap(), 1);
    }

    #[test]
    fn a_window_number_nobody_has_describes_nothing() {
        assert_eq!(window(u32::MAX), None);
        assert!(front_window(u32::MAX).is_err());
    }
}

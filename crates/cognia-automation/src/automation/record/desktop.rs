//! What the recorder asks of the live desktop.
//!
//! One trait, so the whole pipeline — ordering, scope, capture, journal — runs
//! in tests against a desktop that does exactly what the test says.

use std::sync::Arc;

use async_trait::async_trait;

use super::scope::WindowSnapshot;
use crate::automation::input_monitor::InputModifiers;
use crate::automation::platform::shared::{credential_window, screenshot};
use crate::automation::types::{
    ElementInfo, ImageFormat, MonitorInfo, Point, Rect, Screenshot, ScreenshotOpts,
};
use crate::automation::worker::AutomationHandle;

#[async_trait]
pub trait Desktop: Send + Sync {
    /// Every window on screen except Cognia's own.
    async fn windows(&self) -> Vec<WindowSnapshot>;
    async fn monitors(&self) -> Vec<MonitorInfo>;
    /// Whether one of Cognia's own windows is the front-most at this point.
    async fn own_window_at(&self, point: Point) -> bool;
    async fn element_at(&self, point: Point) -> Option<ElementInfo>;
    async fn focused_element(&self) -> Option<ElementInfo>;
    async fn capture_region(&self, rect: Rect) -> Option<Screenshot>;
    async fn capture_display(&self, monitor_id: &str) -> Option<Screenshot>;
    async fn credential_window_focused(&self) -> bool;
    /// Modifier keys held right now. Called as a button goes down.
    fn held_modifiers(&self) -> InputModifiers;
}

pub struct LiveDesktop {
    handle: AutomationHandle,
}

impl LiveDesktop {
    pub fn new(handle: AutomationHandle) -> Arc<Self> {
        Arc::new(Self { handle })
    }
}

/// Window and display queries are system calls that can take a while.
async fn blocking<T: Send + 'static>(query: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(query).await.ok()
}

#[async_trait]
impl Desktop for LiveDesktop {
    async fn windows(&self) -> Vec<WindowSnapshot> {
        blocking(snapshot_windows).await.unwrap_or_default()
    }

    async fn monitors(&self) -> Vec<MonitorInfo> {
        blocking(screenshot::list_monitors)
            .await
            .unwrap_or_default()
    }

    async fn own_window_at(&self, point: Point) -> bool {
        blocking(move || platform::own_window_at(point))
            .await
            .unwrap_or(false)
    }

    async fn element_at(&self, point: Point) -> Option<ElementInfo> {
        let mut element = self.handle.pick_at_point(point).await.ok()?;
        if cfg!(target_os = "macos") {
            // The macOS backend puts the control's own title there.
            element.window_title = None;
        }
        Some(element)
    }

    async fn focused_element(&self) -> Option<ElementInfo> {
        self.handle.get_focus().await.ok()
    }

    async fn capture_region(&self, rect: Rect) -> Option<Screenshot> {
        blocking(move || screenshot::capture_global_region(rect, ImageFormat::Png))
            .await?
            .ok()
    }

    async fn capture_display(&self, monitor_id: &str) -> Option<Screenshot> {
        self.handle
            .screenshot(ScreenshotOpts {
                monitor_id: Some(monitor_id.to_string()),
                ..ScreenshotOpts::default()
            })
            .await
            .ok()
    }

    async fn credential_window_focused(&self) -> bool {
        // Unanswered means a frame that may show a password.
        blocking(credential_window::is_credential_window_focused)
            .await
            .unwrap_or(true)
    }

    fn held_modifiers(&self) -> InputModifiers {
        platform::held_modifiers()
    }
}

/// Enumerate the live window list. Best-effort: an enumeration failure yields an
/// empty list, which reads as scope loss for a scoped recording and as "carry
/// on" for desktop scope — the conservative reading in both cases.
pub fn snapshot_windows() -> Vec<WindowSnapshot> {
    platform::windows()
}

/// Whether the front-most window at a point is ours. A menu, the Dock or an
/// overlay of another application does not count as in front: it can span a
/// display and still let the click through.
#[cfg(any(target_os = "macos", test))]
fn own_in_front(windows: &[WindowSnapshot], own_pid: u32, point: Point) -> bool {
    windows
        .iter()
        .filter(|w| w.contains(point) && (w.ordinary || w.pid == own_pid))
        .max_by_key(|w| w.z)
        .is_some_and(|w| w.pid == own_pid)
}

#[cfg(target_os = "macos")]
mod platform {
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::number::CFNumber;
    use core_foundation::string::{CFString, CFStringRef};
    use core_graphics::event::{CGEvent, CGEventFlags};
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
    use core_graphics::geometry::CGRect;
    use core_graphics::window::{
        create_description_from_array, create_window_list, kCGNullWindowID, kCGWindowBounds,
        kCGWindowLayer, kCGWindowListExcludeDesktopElements, kCGWindowListOptionOnScreenOnly,
        kCGWindowName, kCGWindowNumber, kCGWindowOwnerName, kCGWindowOwnerPID,
    };

    use super::{own_in_front, WindowSnapshot};
    use crate::automation::input_monitor::InputModifiers;
    use crate::automation::platform::ax::raw::system_wide_focused_pid;
    use crate::automation::types::{Point, Rect};

    type Description = CFDictionary<CFString, CFType>;

    fn value<T: core_foundation::ConcreteCFType>(
        dict: &Description,
        key: CFStringRef,
    ) -> Option<T> {
        // SAFETY: the `kCGWindow*` statics are process-lifetime CFStrings owned
        // by CoreGraphics; the get rule retains rather than adopts them.
        let key = unsafe { CFString::wrap_under_get_rule(key) };
        dict.find(key)?.downcast::<T>()
    }

    fn snapshot(dict: &Description, z: i32) -> Option<WindowSnapshot> {
        // SAFETY: immutable process-lifetime CFStringRef constants.
        let (number, owner_pid, bounds, layer, name, owner) = unsafe {
            (
                kCGWindowNumber,
                kCGWindowOwnerPID,
                kCGWindowBounds,
                kCGWindowLayer,
                kCGWindowName,
                kCGWindowOwnerName,
            )
        };
        let int = |key| value::<CFNumber>(dict, key).and_then(|n| n.to_i64());
        let text = |key| value::<CFString>(dict, key).map(|s| s.to_string());
        let rect = CGRect::from_dict_representation(&value::<CFDictionary>(dict, bounds)?)?;
        Some(WindowSnapshot {
            id: u32::try_from(int(number)?).ok()?,
            pid: u32::try_from(int(owner_pid)?).ok()?,
            app_name: text(owner)?,
            title: text(name).unwrap_or_default(),
            rect: Rect {
                x: rect.origin.x.round() as i32,
                y: rect.origin.y.round() as i32,
                width: rect.size.width.round() as i32,
                height: rect.size.height.round() as i32,
            },
            // The list holds what is on screen; a minimized window is not.
            minimized: false,
            focused: false,
            ordinary: int(layer) == Some(0),
            z,
        })
    }

    /// Everything on screen from one query, our own windows included.
    fn all() -> Vec<WindowSnapshot> {
        let Some(dicts) = create_window_list(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID,
        )
        .and_then(create_description_from_array) else {
            return Vec::new();
        };
        // The list runs front to back.
        let count = dicts.len() as i32;
        dicts
            .iter()
            .enumerate()
            .filter_map(|(i, dict)| snapshot(&dict, count - i as i32))
            .collect()
    }

    pub(super) fn windows() -> Vec<WindowSnapshot> {
        let own_pid = std::process::id();
        let mut windows = all();
        // The keyboard belongs to one application, and within it to its
        // front-most ordinary window.
        if let Some(pid) = system_wide_focused_pid() {
            if let Some(window) = windows.iter_mut().find(|w| w.pid == pid && w.ordinary) {
                window.focused = true;
            }
        }
        windows.retain(|w| w.pid != own_pid);
        windows
    }

    pub(super) fn own_window_at(point: Point) -> bool {
        own_in_front(&all(), std::process::id(), point)
    }

    pub(super) fn held_modifiers() -> InputModifiers {
        let flags = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
            .and_then(CGEvent::new)
            .map(|event| event.get_flags())
            .unwrap_or(CGEventFlags::CGEventFlagNull);
        InputModifiers {
            shift: flags.contains(CGEventFlags::CGEventFlagShift),
            ctrl: flags.contains(CGEventFlags::CGEventFlagControl),
            alt: flags.contains(CGEventFlags::CGEventFlagAlternate),
            meta: flags.contains(CGEventFlags::CGEventFlagCommand),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::WindowSnapshot;
    use crate::automation::input_monitor::InputModifiers;
    use crate::automation::types::{Point, Rect};

    /// Tool windows, menus and the taskbar are left out by xcap on Windows, and
    /// so are our own windows.
    pub(super) fn windows() -> Vec<WindowSnapshot> {
        let own_pid = std::process::id();
        let Ok(windows) = xcap::Window::all() else {
            return Vec::new();
        };
        windows
            .iter()
            .filter_map(|w| {
                Some(WindowSnapshot {
                    id: w.id().ok()?,
                    pid: w.pid().ok()?,
                    app_name: w.app_name().ok()?,
                    title: w.title().unwrap_or_default(),
                    rect: Rect {
                        x: w.x().ok()?,
                        y: w.y().ok()?,
                        width: w.width().ok()? as i32,
                        height: w.height().ok()? as i32,
                    },
                    minimized: w.is_minimized().unwrap_or(false),
                    focused: w.is_focused().unwrap_or(false),
                    ordinary: true,
                    z: w.z().unwrap_or(0),
                })
            })
            .filter(|w| w.pid != own_pid)
            .collect()
    }

    #[cfg(target_os = "windows")]
    pub(super) fn own_window_at(point: Point) -> bool {
        use windows::Win32::Foundation::POINT;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetAncestor, GetWindowThreadProcessId, WindowFromPoint, GA_ROOT,
        };
        let mut pid = 0u32;
        // SAFETY: plain queries. A window that vanished in between leaves the
        // pid at zero, which is nobody's.
        unsafe {
            let hit = WindowFromPoint(POINT {
                x: point.x,
                y: point.y,
            });
            GetWindowThreadProcessId(GetAncestor(hit, GA_ROOT), Some(&mut pid));
        }
        pid == std::process::id()
    }

    #[cfg(target_os = "windows")]
    pub(super) fn held_modifiers() -> InputModifiers {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            GetAsyncKeyState, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
        };
        // SAFETY: a plain query of the asynchronous key state.
        let down = |key: VIRTUAL_KEY| unsafe { GetAsyncKeyState(key.0 as i32) } < 0;
        InputModifiers {
            shift: down(VK_SHIFT),
            ctrl: down(VK_CONTROL),
            alt: down(VK_MENU),
            meta: down(VK_LWIN) || down(VK_RWIN),
        }
    }

    // Recording is refused on these platforms before either is asked.
    #[cfg(not(target_os = "windows"))]
    pub(super) fn own_window_at(_point: Point) -> bool {
        false
    }

    #[cfg(not(target_os = "windows"))]
    pub(super) fn held_modifiers() -> InputModifiers {
        InputModifiers::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(pid: u32, z: i32, ordinary: bool) -> WindowSnapshot {
        WindowSnapshot {
            id: z as u32,
            pid,
            app_name: "App".into(),
            title: String::new(),
            rect: Rect {
                x: 0,
                y: 0,
                width: 100,
                height: 100,
            },
            minimized: false,
            focused: false,
            ordinary,
            z,
        }
    }

    #[test]
    fn our_own_window_is_found_only_when_it_is_in_front() {
        const OWN: u32 = 42;
        let at = Point { x: 10, y: 10 };
        // The controller strip floats above the application being recorded.
        let strip = window(OWN, 9, false);
        assert!(own_in_front(&[strip.clone(), window(7, 3, true)], OWN, at));
        // Our main window behind that application is not what was clicked.
        assert!(!own_in_front(
            &[window(7, 5, true), window(OWN, 3, true)],
            OWN,
            at
        ));
        // The Dock spans the display above everything and takes no clicks here.
        assert!(own_in_front(
            &[window(1, 20, false), strip.clone()],
            OWN,
            at
        ));
        assert!(!own_in_front(&[strip], OWN, Point { x: 500, y: 10 }));
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn the_window_list_is_callable() {
        // Host-dependent, so only totality is asserted — mirrors the probe test
        // style in platform/shared/screen_capture.rs.
        let _ = snapshot_windows();
    }
}

//! Windows half of the region picker.
//!
//! - **Freeze:** xcap captures the monitor under the pointer (GDI), before the
//!   overlay is shown. The overlay is fed the frame as BMP (no PNG encode on
//!   the hot path) and the selection is cropped from the same pixels.
//! - **Windows:** `EnumWindows`, which walks top-level windows front-most
//!   first. Bounds are the DWM extended frame (the visible frame, without the
//!   invisible resize borders), in physical pixels — the desktop space on
//!   Windows, where the process is per-monitor DPI aware.
//! - **Controls:** UI Automation, descending from the target window's element
//!   (`ElementFromHandle`) to the smallest child containing the point.
//!   `ElementFromPoint` cannot be used: the overlay covers the monitor and
//!   would answer for itself.

use std::cell::RefCell;
use std::collections::HashMap;
use std::time::{Duration, Instant};

use uiautomation::core::{UICacheRequest, UICondition};
use uiautomation::patterns::UIValuePattern;
use uiautomation::types::{Handle, TreeScope, UIProperty};
use uiautomation::{UIAutomation, UIElement};
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetCursorPos, GetWindowLongW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE, WS_EX_TRANSPARENT,
};

use super::super::frame::FrozenFrame;
use super::super::geometry::{
    intersect, rect_contains, DesktopPoint, DisplayGeometry, WindowSnapshot,
};
use super::super::pins::{LivePin, PinLookupFailure};
use super::super::probe::{ElementHit, ElementProbe};
use super::super::reference::{
    trim_reference_value, DesktopElementReference, ReferenceApp, ReferenceIdentity, ReferenceWindow,
};
use super::super::{PermissionState, PickError, PlatformCapabilities, PortalCapture};
use crate::automation::platform::shared::element_locator::{ElementLocator, LocatorBackend};
use crate::automation::platform::uia::locator::{
    automation_id, bounds, class_name, control_type_name, locator_for_element_in_window, name,
    resolve_locator, window_locator,
};
use crate::automation::platform::uia::process_name;
use crate::automation::types::Rect;

/// How long one hover may spend descending. The pointer has moved on long
/// before a slower answer would arrive.
const HOVER_BUDGET: Duration = Duration::from_millis(150);
/// At confirmation the answer matters more than speed.
const CONFIRM_BUDGET: Duration = Duration::from_millis(1000);
/// Depth bound for the descent; real hierarchies are well under 30 deep.
const MAX_DESCENT_DEPTH: usize = 48;
/// Children inspected per level. A list with thousands of rows is clipped,
/// not walked; the row under the pointer is almost always among the visible
/// first few hundred.
const MAX_CHILDREN_PER_LEVEL: usize = 600;
const MIN_WINDOW_SIDE: i32 = 8;
const TITLE_CAPACITY: usize = 512;
const CLASS_CAPACITY: usize = 256;
/// The desktop itself (wallpaper and icons) is not a window anyone means.
const DESKTOP_CLASSES: [&str; 2] = ["Progman", "WorkerW"];

pub fn capabilities() -> PlatformCapabilities {
    PlatformCapabilities {
        supported: true,
        platform: "windows".into(),
        // Windows asks for neither: any desktop app may capture the screen
        // and read UI Automation.
        screen_recording: PermissionState::NotRequired,
        accessibility: PermissionState::NotRequired,
        element_snap: true,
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
    let mut point = POINT::default();
    // SAFETY: a plain out-parameter read.
    unsafe { GetCursorPos(&mut point) }.ok()?;
    Some(DesktopPoint {
        x: f64::from(point.x),
        y: f64::from(point.y),
    })
}

pub fn freeze_display_at(point: DesktopPoint) -> Result<(DisplayGeometry, FrozenFrame), PickError> {
    let failed = |error: xcap::XCapError| PickError::capture_failed(error.to_string());
    let monitor = match xcap::Monitor::from_point(point.x.round() as i32, point.y.round() as i32) {
        Ok(monitor) => monitor,
        Err(_) => xcap::Monitor::all()
            .map_err(failed)?
            .into_iter()
            .find(|monitor| monitor.is_primary().unwrap_or(false))
            .ok_or_else(|| PickError::capture_failed("no monitor"))?,
    };
    let x = monitor.x().map_err(failed)?;
    let y = monitor.y().map_err(failed)?;
    let width = monitor.width().map_err(failed)?;
    let height = monitor.height().map_err(failed)?;
    let scale = f64::from(monitor.scale_factor().map_err(failed)?);
    if !scale.is_finite() || scale <= 0.0 {
        return Err(PickError::capture_failed(format!("monitor scale {scale}")));
    }
    let image = monitor.capture_image().map_err(failed)?;
    let geometry = DisplayGeometry {
        id: monitor.id().map_err(failed)?.to_string(),
        desktop_bounds: Rect {
            x,
            y,
            width: i32::try_from(width).map_err(|_| PickError::capture_failed("monitor width"))?,
            height: i32::try_from(height)
                .map_err(|_| PickError::capture_failed("monitor height"))?,
        },
        // WebView2 lays out in DIPs: one CSS pixel is `scale` physical pixels.
        css_per_desktop_unit: 1.0 / scale,
        pixel_width: image.width(),
        pixel_height: image.height(),
    };
    Ok((geometry, FrozenFrame::from_rgba(image)))
}

/// The facts `EnumWindows` reports for one top-level window.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RawWindow {
    hwnd: u64,
    pid: u32,
    bounds: Rect,
    visible: bool,
    minimized: bool,
    cloaked: bool,
    mouse_transparent: bool,
    class_name: Option<String>,
    title: Option<String>,
}

fn utf16_prefix(buffer: &[u16], len: i32) -> Option<String> {
    let len = usize::try_from(len).ok()?.min(buffer.len());
    let text = String::from_utf16_lossy(&buffer[..len]);
    (!text.is_empty()).then_some(text)
}

unsafe extern "system" fn collect_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
    // SAFETY: `lparam` is the `&mut Vec<RawWindow>` `enumerate_windows`
    // passed, alive for the whole synchronous `EnumWindows` call. Every call
    // below is a read-only Win32 query.
    let out = unsafe { &mut *(lparam.0 as *mut Vec<RawWindow>) };
    let mut rect = RECT::default();
    let frame_ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut _,
            std::mem::size_of::<RECT>() as u32,
        )
    }
    .is_ok();
    if !frame_ok && unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
        return BOOL(1);
    }
    let mut cloaked_flag: u32 = 0;
    let cloaked = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked_flag as *mut u32 as *mut _,
            std::mem::size_of::<u32>() as u32,
        )
    }
    .map(|_| cloaked_flag != 0)
    .unwrap_or(false);
    let mut pid = 0_u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32)) };
    let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    let mut class_buffer = [0_u16; CLASS_CAPACITY];
    let class_len = unsafe { GetClassNameW(hwnd, &mut class_buffer) };
    let mut title_buffer = [0_u16; TITLE_CAPACITY];
    let title_len = unsafe { GetWindowTextW(hwnd, &mut title_buffer) };
    out.push(RawWindow {
        hwnd: hwnd.0 as usize as u64,
        pid,
        bounds: Rect {
            x: rect.left,
            y: rect.top,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
        },
        visible: unsafe { IsWindowVisible(hwnd) }.as_bool(),
        minimized: unsafe { IsIconic(hwnd) }.as_bool(),
        cloaked,
        mouse_transparent: ex_style & WS_EX_TRANSPARENT.0 != 0,
        class_name: utf16_prefix(&class_buffer, class_len),
        title: utf16_prefix(&title_buffer, title_len),
    });
    BOOL(1)
}

fn enumerate_windows() -> Vec<RawWindow> {
    let mut out: Vec<RawWindow> = Vec::new();
    // SAFETY: see `collect_window`.
    let _ = unsafe {
        EnumWindows(
            Some(collect_window),
            LPARAM(&mut out as *mut Vec<RawWindow> as isize),
        )
    };
    out
}

/// One raw window → a snapshot entry, or `None` when it neither blocks the
/// snap nor can be a target: hidden, minimised, cloaked (another virtual
/// desktop, a suspended UWP frame), click-through, the desktop, degenerate,
/// or off this monitor.
fn snapshot_from_raw(
    raw: RawWindow,
    display: Rect,
    own_pid: u32,
    app_name: impl FnOnce(u32) -> Option<String>,
) -> Option<WindowSnapshot> {
    if !raw.visible || raw.minimized || raw.cloaked || raw.mouse_transparent || raw.pid == 0 {
        return None;
    }
    if raw
        .class_name
        .as_deref()
        .is_some_and(|class| DESKTOP_CLASSES.contains(&class))
    {
        return None;
    }
    if raw.bounds.width < MIN_WINDOW_SIDE || raw.bounds.height < MIN_WINDOW_SIDE {
        return None;
    }
    intersect(raw.bounds, display)?;
    Some(WindowSnapshot {
        id: raw.hwnd,
        pid: raw.pid,
        app_name: app_name(raw.pid),
        bundle_id: None,
        title: raw.title,
        bounds: raw.bounds,
        // Cognia's own windows block the snap but are never a target.
        selectable: raw.pid != own_pid,
    })
}

pub fn list_windows(display: &DisplayGeometry, own_pid: u32) -> Vec<WindowSnapshot> {
    let mut names: HashMap<u32, Option<String>> = HashMap::new();
    enumerate_windows()
        .into_iter()
        .filter_map(|raw| {
            snapshot_from_raw(raw, display.desktop_bounds, own_pid, |pid| {
                names
                    .entry(pid)
                    .or_insert_with(|| process_name(pid))
                    .clone()
            })
        })
        .collect()
}

/// `UIAutomation::new` initialises COM (MTA) on the calling thread; a thread
/// already in an STA refuses that, and then the existing apartment is used.
fn new_automation() -> Option<UIAutomation> {
    UIAutomation::new()
        .or_else(|_| UIAutomation::new_direct())
        .ok()
}

/// The fields a reference's fingerprint covers, read through the same
/// accessors the locator recipe and the UIA backend's `ElementInfo` use.
/// A password box's name (its label) is left out, as on macOS.
fn reference_identity(element: &UIElement) -> ReferenceIdentity {
    let password = element.is_password().unwrap_or(false);
    ReferenceIdentity {
        role: control_type_name(element),
        subrole: class_name(element),
        identifier: automation_id(element),
        name: if password { None } else { name(element) },
    }
}

thread_local! {
    /// The automation worker's own instance for pin lookups, made once.
    static PIN_AUTOMATION: RefCell<Option<UIAutomation>> = const { RefCell::new(None) };
}

/// Read a pinned reference live (`pins`). Runs on the automation worker
/// during `get_app_state`.
pub fn describe_pin(locator: &str) -> Result<LivePin, PinLookupFailure> {
    let decoded = ElementLocator::decode(locator).ok_or(PinLookupFailure::Unsupported)?;
    if decoded.backend != LocatorBackend::Uia || decoded.capture_id.is_some() {
        return Err(PinLookupFailure::Unsupported);
    }
    PIN_AUTOMATION.with(|slot| {
        let mut slot = slot.borrow_mut();
        if slot.is_none() {
            *slot = new_automation();
        }
        let automation = slot.as_ref().ok_or(PinLookupFailure::Unsupported)?;
        let element =
            resolve_locator(automation, &decoded).map_err(|_| PinLookupFailure::NotFound)?;
        Ok(LivePin {
            pid: element.get_process_id().unwrap_or(decoded.app.pid),
            fingerprint: reference_identity(&element).fingerprint(),
            role: control_type_name(&element),
            subrole: class_name(&element),
            identifier: automation_id(&element),
            bounds: bounds(&element),
        })
    })
}

/// The UIA objects one probe thread reuses for every query.
struct UiaContext {
    automation: UIAutomation,
    /// `TrueCondition`: the raw view, as the locator and the tree walk use.
    condition: UICondition,
    /// Bounds and off-screen state fetched with the children in one
    /// cross-process call per level instead of two per child.
    cache: UICacheRequest,
}

impl UiaContext {
    fn new() -> Option<Self> {
        let automation = new_automation()?;
        let condition = automation.create_true_condition().ok()?;
        let cache = automation.create_cache_request().ok()?;
        cache.add_property(UIProperty::BoundingRectangle).ok()?;
        cache.add_property(UIProperty::IsOffscreen).ok()?;
        // The default filter is the control view; elements the raw-view
        // search returns outside it would come back without their cache.
        cache.set_tree_filter(condition.clone()).ok()?;
        Some(Self {
            automation,
            condition,
            cache,
        })
    }

    /// The element for a top-level window, checked to still belong to the
    /// process that owned it when the display was frozen (HWNDs are reused).
    fn window_element(&self, window: &WindowSnapshot) -> Option<UIElement> {
        let handle = Handle::from(window.id as isize);
        let element = self.automation.element_from_handle(handle).ok()?;
        (element.get_process_id().ok() == Some(window.pid)).then_some(element)
    }

    /// Descend from `root` to the smallest on-screen raw child containing
    /// `point`, level by level. `None` when nothing finer than `root` holds
    /// the point (or the budget ran out before the first level).
    fn descend(
        &self,
        root: &UIElement,
        point: DesktopPoint,
        deadline: Instant,
    ) -> Option<UIElement> {
        let mut current = root.clone();
        let mut descended = false;
        for _ in 0..MAX_DESCENT_DEPTH {
            if Instant::now() >= deadline {
                break;
            }
            let Ok(children) =
                current.find_all_build_cache(TreeScope::Children, &self.condition, &self.cache)
            else {
                break;
            };
            let mut best: Option<(UIElement, i64)> = None;
            for child in children.into_iter().take(MAX_CHILDREN_PER_LEVEL) {
                let offscreen = child
                    .get_cached_property_value(UIProperty::IsOffscreen)
                    .ok()
                    .and_then(|value| -> Option<bool> { value.try_into().ok() })
                    .unwrap_or(false);
                if offscreen {
                    continue;
                }
                let Ok(rect) = child.get_cached_bounding_rectangle() else {
                    continue;
                };
                let rect = Rect {
                    x: rect.get_left(),
                    y: rect.get_top(),
                    width: rect.get_right() - rect.get_left(),
                    height: rect.get_bottom() - rect.get_top(),
                };
                if !rect_contains(rect, point) {
                    continue;
                }
                let area = i64::from(rect.width) * i64::from(rect.height);
                // `<=`: of two equal candidates the later sibling, which UIA
                // lists in front, wins.
                if best.as_ref().is_none_or(|(_, smallest)| area <= *smallest) {
                    best = Some((child, area));
                }
            }
            match best {
                Some((child, _)) => {
                    current = child;
                    descended = true;
                }
                None => break,
            }
        }
        descended.then_some(current)
    }
}

/// What a highlight shows: the name, else the localized control type
/// ("button"). Never a value.
fn display_name(element: &UIElement) -> Option<String> {
    name(element).or_else(|| {
        element
            .get_localized_control_type()
            .ok()
            .filter(|kind| !kind.is_empty())
    })
}

struct UiaProbe {
    /// `None` when UI Automation could not be created on this thread; every
    /// hover then answers "nothing finer than the window".
    context: Option<UiaContext>,
}

impl ElementProbe for UiaProbe {
    fn element_at(&mut self, window: &WindowSnapshot, point: DesktopPoint) -> Option<ElementHit> {
        let context = self.context.as_ref()?;
        let root = context.window_element(window)?;
        let element = context.descend(&root, point, Instant::now() + HOVER_BUDGET)?;
        Some(ElementHit {
            rect: bounds(&element)?,
            role: control_type_name(&element),
            name: display_name(&element),
        })
    }

    fn reference_at(
        &mut self,
        window: &WindowSnapshot,
        point: DesktopPoint,
        want_window: bool,
    ) -> Result<DesktopElementReference, PickError> {
        let context = self
            .context
            .as_ref()
            .ok_or_else(|| PickError::capture_failed("UI Automation is unavailable"))?;
        let root = context
            .window_element(window)
            .ok_or(PickError::TargetChanged)?;
        let target = if want_window {
            root.clone()
        } else {
            context
                .descend(&root, point, Instant::now() + CONFIRM_BUDGET)
                .ok_or(PickError::TargetChanged)?
        };
        let target_bounds = bounds(&target).ok_or(PickError::TargetChanged)?;
        let window_title = name(&root).or_else(|| window.title.clone());
        let window_class = class_name(&root);
        let process = process_name(window.pid);
        let locator = if want_window {
            Some(window_locator(&root, window.pid, process.as_deref()))
        } else {
            locator_for_element_in_window(
                &context.automation,
                &target,
                &root,
                window.pid,
                process.as_deref(),
            )
        }
        .ok_or(PickError::TargetChanged)?;

        let identity = reference_identity(&target);
        let password = target.is_password().unwrap_or(false);
        let value = if password || want_window {
            None
        } else {
            trim_reference_value(
                target
                    .get_pattern::<UIValuePattern>()
                    .ok()
                    .and_then(|pattern| pattern.get_value().ok()),
            )
        };
        let fingerprint = identity.fingerprint();
        let ReferenceIdentity {
            role,
            subrole,
            identifier,
            name,
        } = identity;
        Ok(DesktopElementReference {
            platform: "windows".into(),
            app: ReferenceApp {
                pid: window.pid,
                name: window.app_name.clone().or_else(|| process.clone()),
                bundle_id: None,
                process_name: process,
            },
            window: ReferenceWindow {
                title: window_title,
                class_name: window_class,
            },
            is_window: want_window,
            role,
            subrole,
            identifier,
            name,
            value,
            bounds: target_bounds,
            locator: locator.encode(),
            fingerprint,
            captured_at: chrono::Utc::now().timestamp_millis(),
        })
    }
}

pub fn new_probe() -> Box<dyn ElementProbe> {
    Box::new(UiaProbe {
        context: UiaContext::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(pid: u32) -> RawWindow {
        RawWindow {
            hwnd: 0x1234,
            pid,
            bounds: Rect {
                x: 100,
                y: 100,
                width: 800,
                height: 600,
            },
            visible: true,
            minimized: false,
            cloaked: false,
            mouse_transparent: false,
            class_name: Some("Notepad".into()),
            title: Some("Untitled - Notepad".into()),
        }
    }

    fn display() -> Rect {
        Rect {
            x: 0,
            y: 0,
            width: 2560,
            height: 1440,
        }
    }

    #[test]
    fn a_normal_window_becomes_a_selectable_snapshot() {
        let snapshot =
            snapshot_from_raw(raw(42), display(), 1, |_| Some("notepad".into())).unwrap();
        assert_eq!(snapshot.id, 0x1234);
        assert_eq!(snapshot.app_name.as_deref(), Some("notepad"));
        assert_eq!(snapshot.title.as_deref(), Some("Untitled - Notepad"));
        assert!(snapshot.selectable);
    }

    #[test]
    fn own_windows_block_but_are_not_targets() {
        let snapshot = snapshot_from_raw(raw(1), display(), 1, |_| None).unwrap();
        assert!(!snapshot.selectable);
    }

    #[test]
    fn hidden_cloaked_click_through_desktop_and_offscreen_windows_are_dropped() {
        let cases: Vec<RawWindow> = vec![
            RawWindow {
                visible: false,
                ..raw(42)
            },
            RawWindow {
                minimized: true,
                ..raw(42)
            },
            RawWindow {
                cloaked: true,
                ..raw(42)
            },
            RawWindow {
                mouse_transparent: true,
                ..raw(42)
            },
            RawWindow {
                class_name: Some("WorkerW".into()),
                ..raw(42)
            },
            RawWindow {
                bounds: Rect {
                    x: 5000,
                    y: 0,
                    width: 800,
                    height: 600,
                },
                ..raw(42)
            },
            RawWindow {
                bounds: Rect {
                    x: 0,
                    y: 0,
                    width: 4,
                    height: 600,
                },
                ..raw(42)
            },
        ];
        for case in cases {
            assert!(
                snapshot_from_raw(case.clone(), display(), 1, |_| None).is_none(),
                "{case:?}"
            );
        }
    }

    #[test]
    fn utf16_titles_are_cut_at_the_reported_length() {
        let buffer: Vec<u16> = "Café — 文档\0garbage".encode_utf16().collect();
        assert_eq!(utf16_prefix(&buffer, 9).as_deref(), Some("Café — 文档"));
        assert_eq!(utf16_prefix(&buffer, 0), None);
        assert_eq!(utf16_prefix(&buffer, -1), None);
    }

    #[test]
    fn capabilities_need_no_permission() {
        let caps = capabilities();
        assert!(caps.supported);
        assert_eq!(caps.screen_recording, PermissionState::NotRequired);
        assert_eq!(caps.accessibility, PermissionState::NotRequired);
    }
}

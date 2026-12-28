//! Display-topology helpers — enumerate monitors, find/snapshot the current
//! primary, and promote a target monitor to primary (`ChangeDisplaySettingsEx`
//! + `CDS_SET_PRIMARY`, repositioning the others, then a final null apply).
//!
//! Making the virtual display primary is what keeps capture (`capture_primary`
//! picks `is_primary()`) and input (`MOUSEEVENTF_ABSOLUTE` normalizes to the
//! primary monitor) coordinate-consistent without touching those modules. On
//! release the driver restores the snapshotted primary.
//!
//! Windows-only; non-Windows builds get stubs so the crate compiles.

use super::VddError;

/// One active display device. Constructed by the Windows `imp` enumeration (and
/// a cross-platform equality test); off-Windows the stubs below never build one,
/// so the type is dead there by design.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayInfo {
    /// GDI device name, e.g. `\\.\DISPLAY1`.
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

impl DisplayInfo {
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    pub fn contains(&self, x: i32, y: i32) -> bool {
        let inside = |at: i32, start: i32, length: u32| {
            (0..i64::from(length)).contains(&(i64::from(at) - i64::from(start)))
        };
        inside(x, self.x, self.width) && inside(y, self.y, self.height)
    }

    /// Where a window of this size goes on the display, cut down if it is
    /// larger than the display: `(x, y, width, height)`.
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    pub fn fit(&self, width: i32, height: i32) -> (i32, i32, i32, i32) {
        let within = |length: i32, available: u32| {
            length.clamp(1, i32::try_from(available).unwrap_or(i32::MAX))
        };
        (
            self.x,
            self.y,
            within(width, self.width),
            within(height, self.height),
        )
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::ffi::c_void;

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HWND, POINTL};
    use windows::Win32::Graphics::Gdi::{
        ChangeDisplaySettingsExW, EnumDisplayDevicesW, EnumDisplaySettingsW, GetMonitorInfoW,
        MonitorFromWindow, CDS_NORESET, CDS_SET_PRIMARY, CDS_TYPE, CDS_UPDATEREGISTRY, DEVMODEW,
        DISPLAY_DEVICEW, DISPLAY_DEVICE_ACTIVE, DISPLAY_DEVICE_PRIMARY_DEVICE,
        DISP_CHANGE_SUCCESSFUL, DM_POSITION, ENUM_CURRENT_SETTINGS, MONITORINFOEXW,
        MONITOR_DEFAULTTONEAREST,
    };

    fn wide_name(buf: &[u16]) -> String {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    }

    fn devmode_for(name_w: &[u16]) -> Option<DEVMODEW> {
        unsafe {
            let mut dm: DEVMODEW = std::mem::zeroed();
            dm.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
            let ok = EnumDisplaySettingsW(PCWSTR(name_w.as_ptr()), ENUM_CURRENT_SETTINGS, &mut dm);
            if ok.as_bool() {
                Some(dm)
            } else {
                None
            }
        }
    }

    /// Enumerate active display adapters and their current geometry.
    pub fn list_active_devices() -> Vec<DisplayInfo> {
        let mut out = Vec::new();
        unsafe {
            let mut i = 0u32;
            loop {
                let mut dev: DISPLAY_DEVICEW = std::mem::zeroed();
                dev.cb = std::mem::size_of::<DISPLAY_DEVICEW>() as u32;
                if !EnumDisplayDevicesW(PCWSTR::null(), i, &mut dev, 0).as_bool() {
                    break;
                }
                i += 1;
                if dev.StateFlags.0 & DISPLAY_DEVICE_ACTIVE.0 == 0 {
                    continue;
                }
                let name = wide_name(&dev.DeviceName);
                let primary = dev.StateFlags.0 & DISPLAY_DEVICE_PRIMARY_DEVICE.0 != 0;
                if let Some(dm) = devmode_for(&dev.DeviceName) {
                    let pos = dm.Anonymous1.Anonymous2.dmPosition;
                    out.push(DisplayInfo {
                        name,
                        x: pos.x,
                        y: pos.y,
                        width: dm.dmPelsWidth,
                        height: dm.dmPelsHeight,
                        primary,
                    });
                }
            }
        }
        out
    }

    /// Name of the current primary display, if any.
    pub fn current_primary() -> Option<String> {
        list_active_devices()
            .into_iter()
            .find(|d| d.primary)
            .map(|d| d.name)
    }

    /// Promote `target` to primary, repositioning every active display so the
    /// new primary sits at (0,0) and the others keep their relative geometry.
    pub fn set_primary(target: &str) -> Result<(), VddError> {
        let devices = list_active_devices();
        let anchor = devices
            .iter()
            .find(|d| d.name == target)
            .ok_or_else(|| VddError::Topology(format!("display {target} not found")))?;
        let (ox, oy) = (anchor.x, anchor.y);

        unsafe {
            for dev in &devices {
                let name_w: Vec<u16> = dev.name.encode_utf16().chain(std::iter::once(0)).collect();
                let Some(mut dm) = devmode_for(&name_w) else {
                    continue;
                };
                dm.Anonymous1.Anonymous2.dmPosition = POINTL {
                    x: dev.x - ox,
                    y: dev.y - oy,
                };
                dm.dmFields |= DM_POSITION;
                let mut flags = CDS_UPDATEREGISTRY | CDS_NORESET;
                if dev.name == target {
                    flags |= CDS_SET_PRIMARY;
                }
                let rc =
                    ChangeDisplaySettingsExW(PCWSTR(name_w.as_ptr()), Some(&dm), None, flags, None);
                if rc != DISP_CHANGE_SUCCESSFUL {
                    return Err(VddError::Topology(format!(
                        "ChangeDisplaySettingsExW({}) returned {}",
                        dev.name, rc.0
                    )));
                }
            }
            // Apply the batched registry changes.
            let rc = ChangeDisplaySettingsExW(
                PCWSTR::null(),
                None,
                None,
                CDS_TYPE(0),
                None::<*const c_void>,
            );
            if rc != DISP_CHANGE_SUCCESSFUL {
                return Err(VddError::Topology(format!(
                    "ChangeDisplaySettingsExW(apply) returned {}",
                    rc.0
                )));
            }
        }
        Ok(())
    }

    /// A named display, if active.
    pub fn display(name: &str) -> Option<DisplayInfo> {
        list_active_devices().into_iter().find(|d| d.name == name)
    }

    /// The display a window is on, or is closest to.
    pub fn display_of_window(window: HWND) -> Option<String> {
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        unsafe {
            let monitor = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST);
            GetMonitorInfoW(monitor, &mut info.monitorInfo)
                .as_bool()
                .then(|| wide_name(&info.szDevice))
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::{current_primary, display, display_of_window, list_active_devices, set_primary};

// ── Non-Windows stubs ──────────────────────────────────────────────────────
// Only the Windows driver consumes these; off-Windows they exist for API parity
// (and the stub test below), so they're intentionally dead.
#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn list_active_devices() -> Vec<DisplayInfo> {
    Vec::new()
}
#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn current_primary() -> Option<String> {
    None
}
#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn set_primary(_target: &str) -> Result<(), VddError> {
    Err(VddError::Topology(
        "display topology is Windows-only".into(),
    ))
}
#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn display(_name: &str) -> Option<DisplayInfo> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_info_equality() {
        let a = DisplayInfo {
            name: "\\\\.\\DISPLAY1".into(),
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            primary: true,
        };
        assert_eq!(a.clone(), a);
    }

    #[test]
    fn a_window_is_placed_inside_the_display_and_points_beside_it_are_not_on_it() {
        let display = DisplayInfo {
            name: "\\\\.\\DISPLAY3".into(),
            x: -1920,
            y: 100,
            width: 1920,
            height: 1080,
            primary: false,
        };
        assert_eq!(display.fit(800, 600), (-1920, 100, 800, 600));
        assert_eq!(display.fit(4000, 2000), (-1920, 100, 1920, 1080));
        assert!(display.contains(-1920, 100) && display.contains(-1, 1179));
        assert!(!display.contains(0, 100) && !display.contains(-1, 1180));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn stubs_report_no_displays_off_windows() {
        assert!(list_active_devices().is_empty());
        assert!(current_primary().is_none());
        assert!(set_primary("x").is_err());
        assert!(display("x").is_none());
    }
}

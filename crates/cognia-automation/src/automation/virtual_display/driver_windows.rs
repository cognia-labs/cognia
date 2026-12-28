//! Windows `VddDriver` — composes `parsec_vdd` (device + IOCTLs), `topology`
//! (snapshot prior primary, promote the virtual display to primary, restore on
//! release), and a thread-affine `ES_SYSTEM_REQUIRED` system-sleep keepalive.
//!
//! Built by `super::build_driver()` **on the controller thread**, so it may
//! hold the `!Send` device handle and own the thread-local execution-state
//! assertion for the duration the display is up.
//!
//! Being primary only decides where the whole-screen capture looks. A window
//! that is already open stays on the monitor it was on, so the automation
//! worker brings the window it works on to the virtual display
//! ([`bring_window`]) and refuses input anywhere else ([`check_window`],
//! [`check_point`]). Windows it moved go back when the display is taken down.

use std::collections::HashSet;
use std::thread::sleep;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowRect, GetWindowThreadProcessId, IsZoomed, SetWindowPos, ShowWindow, SWP_NOACTIVATE,
    SWP_NOOWNERZORDER, SWP_NOZORDER, SW_MAXIMIZE, SW_RESTORE,
};

use super::parsec_vdd::VddDevice;
use super::{topology, AcquiredDisplay, ReleaseReason, VddDriver, VddError};
use crate::automation::types::{AutomationError, Point, Result as AutomationResult};

/// How long to wait for the freshly-added virtual monitor to enumerate.
const ENUMERATE_TIMEOUT: Duration = Duration::from_secs(3);

/// The virtual display while it is up, for the worker thread.
struct Owned {
    monitor: String,
    moved: Vec<MovedWindow>,
}

/// Where a window was, relative to its monitor: positions on the desktop
/// change with the primary display.
struct MovedWindow {
    window: isize,
    process: u32,
    monitor: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    maximized: bool,
}

static OWNED: Mutex<Option<Owned>> = Mutex::new(None);

fn lost(message: impl Into<String>) -> AutomationError {
    AutomationError::BackendError {
        message: format!("screen-off display: {}", message.into()),
    }
}

/// The display, as long as it still is the primary one.
fn live(owned: &Owned) -> AutomationResult<topology::DisplayInfo> {
    topology::display(&owned.monitor)
        .filter(|display| display.primary)
        .ok_or_else(|| lost("it is gone or no longer the primary display"))
}

pub fn is_up() -> bool {
    OWNED.lock().is_some()
}

/// A picture of the primary display shows the virtual one, if that is up.
pub fn check_primary() -> AutomationResult<()> {
    OWNED
        .lock()
        .as_ref()
        .map_or(Ok(()), |owned| live(owned).map(|_| ()))
}

pub fn check_point(point: Point) -> AutomationResult<()> {
    match OWNED.lock().as_ref() {
        Some(owned) if !live(owned)?.contains(point.x, point.y) => {
            Err(lost("the point is outside of it"))
        }
        _ => Ok(()),
    }
}

pub fn check_window(window: HWND) -> AutomationResult<()> {
    match OWNED.lock().as_ref() {
        Some(owned)
            if topology::display_of_window(window).as_deref()
                != Some(live(owned)?.name.as_str()) =>
        {
            Err(lost("the window is on another display"))
        }
        _ => Ok(()),
    }
}

fn place(window: HWND, (x, y, width, height): (i32, i32, i32, i32), maximized: bool) -> bool {
    unsafe {
        let placed = SetWindowPos(
            window,
            None,
            x,
            y,
            width,
            height,
            SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE,
        )
        .is_ok();
        if maximized {
            // It fills the monitor it is on, so this comes after the move.
            let _ = ShowWindow(window, SW_MAXIMIZE);
        }
        placed
    }
}

/// Bring the window a call works on to the virtual display. Does nothing while
/// no display is up, or if the window is on it already.
pub fn bring_window(window: HWND) -> AutomationResult<()> {
    let mut owned = OWNED.lock();
    let Some(owned) = owned.as_mut() else {
        return Ok(());
    };
    let display = live(owned)?;
    let monitor = topology::display_of_window(window);
    if monitor.as_deref() == Some(owned.monitor.as_str()) {
        return Ok(());
    }
    let mut rect = RECT::default();
    let mut process = 0;
    let maximized = unsafe { IsZoomed(window) }.as_bool();
    unsafe {
        if maximized {
            // A maximized window keeps to its monitor.
            let _ = ShowWindow(window, SW_RESTORE);
        }
        GetWindowRect(window, &mut rect).map_err(|error| lost(error.to_string()))?;
        GetWindowThreadProcessId(window, Some(&mut process));
    }
    let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
    if let Some(from) = monitor.as_deref().and_then(topology::display) {
        let moved = MovedWindow {
            window: window.0 as isize,
            process,
            x: rect.left - from.x,
            y: rect.top - from.y,
            monitor: from.name,
            width,
            height,
            maximized,
        };
        // Remember where it was first, not where somebody dragged it since.
        if !owned.moved.iter().any(|known| known.window == moved.window) {
            owned.moved.push(moved);
        }
    }
    place(window, display.fit(width, height), maximized);
    if topology::display_of_window(window).as_deref() != Some(owned.monitor.as_str()) {
        return Err(lost("the window could not be moved onto it"));
    }
    Ok(())
}

/// Put a window back, unless it was closed or its monitor is still gone.
fn put_back(moved: &MovedWindow) {
    let window = HWND(moved.window as *mut std::ffi::c_void);
    let mut process = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut process)) };
    // A handle can be given to another window once its own is closed.
    if process == 0 || process != moved.process {
        return;
    }
    let Some(monitor) = topology::display(&moved.monitor) else {
        return;
    };
    if moved.maximized {
        let _ = unsafe { ShowWindow(window, SW_RESTORE) };
    }
    let (x, y) = (monitor.x + moved.x, monitor.y + moved.y);
    place(window, (x, y, moved.width, moved.height), moved.maximized);
}

#[derive(Default)]
pub struct WindowsVddDriver {
    device: Option<VddDevice>,
    index: Option<u32>,
    monitor: Option<String>,
    prev_primary: Option<String>,
    keepalive: bool,
}

impl WindowsVddDriver {
    pub fn new() -> Self {
        Self::default()
    }

    fn assert_keepalive(&mut self) {
        // ES_SYSTEM_REQUIRED keeps the machine awake; the virtual display is
        // the render surface, so ES_DISPLAY_REQUIRED is intentionally omitted.
        unsafe {
            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        }
        self.keepalive = true;
    }

    fn clear_keepalive(&mut self) {
        if self.keepalive {
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS);
            }
            self.keepalive = false;
        }
    }

    /// Poll until a display name appears that wasn't present in `before`.
    fn wait_for_new_display(before: &HashSet<String>) -> Option<String> {
        let deadline = Instant::now() + ENUMERATE_TIMEOUT;
        while Instant::now() < deadline {
            for dev in topology::list_active_devices() {
                if !before.contains(&dev.name) {
                    return Some(dev.name);
                }
            }
            sleep(Duration::from_millis(100));
        }
        None
    }
}

impl VddDriver for WindowsVddDriver {
    fn acquire(&mut self) -> Result<AcquiredDisplay, VddError> {
        let before: HashSet<String> = topology::list_active_devices()
            .into_iter()
            .map(|d| d.name)
            .collect();

        let device = VddDevice::open()?;
        let index = device.add_display()?;

        let monitor = Self::wait_for_new_display(&before).ok_or_else(|| {
            // The display never enumerated — unplug so we don't leak it.
            let _ = device.remove_display(index);
            VddError::Driver("virtual display did not enumerate within timeout".into())
        })?;

        let prev_primary = topology::current_primary();
        topology::set_primary(&monitor).inspect_err(|_| {
            let _ = device.remove_display(index);
        })?;
        self.assert_keepalive();

        let (width, height) = topology::display(&monitor)
            .map_or((1920, 1080), |display| (display.width, display.height));
        *OWNED.lock() = Some(Owned {
            monitor: monitor.clone(),
            moved: Vec::new(),
        });

        self.device = Some(device);
        self.index = Some(index);
        self.monitor = Some(monitor.clone());
        self.prev_primary = prev_primary;

        Ok(AcquiredDisplay {
            label: monitor,
            width,
            height,
        })
    }

    fn ping(&mut self) -> Result<(), VddError> {
        match &self.device {
            Some(dev) => dev.ping(),
            None => Err(VddError::Driver("ping with no acquired device".into())),
        }
    }

    fn release(&mut self, _reason: ReleaseReason) {
        self.clear_keepalive();
        // From here on no call may take the main screen for this display.
        let moved = OWNED.lock().take().map(|owned| owned.moved);
        if let (Some(dev), Some(idx)) = (&self.device, self.index) {
            let _ = dev.remove_display(idx);
        }
        if let Some(prev) = self.prev_primary.take() {
            // Best-effort — if the physical display is still gone this is a
            // no-op until it returns, which is harmless.
            let _ = topology::set_primary(&prev);
        }
        moved.iter().flatten().for_each(put_back);
        self.device = None;
        self.index = None;
        self.monitor = None;
    }

    fn is_acquired(&self) -> bool {
        self.device.is_some()
    }
}

impl Drop for WindowsVddDriver {
    fn drop(&mut self) {
        if self.is_acquired() {
            self.release(ReleaseReason::Shutdown);
        } else {
            self.clear_keepalive();
        }
    }
}

#[cfg(test)]
mod tests {
    // The acquire/ping/release path drives real Win32 display + parsec-vdd
    // IOCTLs and cannot run in CI without the signed driver loaded + a display
    // present; it is validated on-hardware per the plan's verification section.
    // The cross-platform controller state machine is covered by
    // `controller.rs` tests against a mock driver.
    #[test]
    fn windows_driver_constructs() {
        let d = super::WindowsVddDriver::new();
        assert!(!super::VddDriver::is_acquired(&d));
    }
}

//! Linux back-end. It looks and never acts.
//!
//!   - Screenshots go through xcap, which finds the monitors over X11.
//!   - `get_focus` / `pick_at_point` ask `xdotool` for the window's pid and
//!     title and `/proc/<pid>/comm` for the process name, cached for 250ms.
//!   - Every kind of input goes through an application session with an element
//!     tree, and there is no AT-SPI reader to build one from. `capabilities`
//!     says so, and says which of the two reads this session allows.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use enigo::{Enigo, Mouse, Settings};
use once_cell::sync::Lazy;

use crate::automation::backend::AutomationBackend;
use crate::automation::platform::shared::{linux_session, screenshot};
use crate::automation::types::*;

pub struct AtspiBackend;

impl AtspiBackend {
    pub fn new() -> std::result::Result<Self, String> {
        Ok(Self)
    }
}

impl AutomationBackend for AtspiBackend {
    fn capabilities(&self) -> Capabilities {
        let env = |name| std::env::var(name).unwrap_or_default();
        let session = linux_session::detect(
            &env("XDG_SESSION_TYPE"),
            &env("WAYLAND_DISPLAY"),
            &env("DISPLAY"),
        );
        let monitors = screenshot::list_monitors();
        Capabilities {
            operations: OperationCapabilities::default(),
            platform: Platform::Linux,
            has_uia: false,
            has_input_sim: false,
            has_screenshot: !monitors.is_empty(),
            has_events: false,
            has_a11y_tree: false,
            has_window_info: linux_session::has_x11(session) && command_on_path("xdotool"),
            linux_session: Some(session),
            monitors,
        }
    }

    fn get_focus(&self) -> Result<ElementInfo> {
        let snap = read_focused_window()?;
        Ok(focused_to_element_info(&snap))
    }

    fn screenshot(&self, opts: ScreenshotOpts) -> Result<Screenshot> {
        screenshot::capture_primary(&opts)
    }

    fn cursor_position(&self) -> Result<Point> {
        let failed = |message: String| AutomationError::BackendError { message };
        let (x, y) = Enigo::new(&Settings::default())
            .map_err(|e| failed(format!("enigo init failed: {e}")))?
            .location()
            .map_err(|e| failed(format!("cursor_position: {e}")))?;
        Ok(Point { x, y })
    }

    fn pick_at_point(&self, _point: Point) -> Result<ElementInfo> {
        // The pick affordance moves the user's cursor onto the target
        // before calling us, so "window under the cursor" IS the picked
        // window — `xdotool getmouselocation --shell` resolves it without
        // needing AT-SPI accessibility-at-point. Graceful fallback to the
        // focused window (pre-existing behavior) when the window id can't
        // be resolved (e.g. Wayland without XWayland hit-testing).
        match window_under_cursor() {
            Ok(info) => Ok(info),
            Err(_) => {
                let snap = read_focused_window()?;
                Ok(focused_to_element_info(&snap))
            }
        }
    }
}

fn command_on_path(name: &str) -> bool {
    let path = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path) {
        if dir.join(name).is_file() {
            return true;
        }
        // Best-effort .exe suffix check just in case Wine / cross-build
        // environments throw one in — harmless on a real Linux host.
        if dir.join(format!("{name}.exe")).is_file() {
            return true;
        }
    }
    false
}

// ─────────────────────────────────────────────────────────────────────────────
// Focused-window metadata via xdotool + /proc/<pid>/comm. Cached for 250ms.
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct FocusedSnapshot {
    process_name: Option<String>,
    window_title: Option<String>,
    pid: Option<u32>,
}

struct FocusedCache {
    snapshot: Option<FocusedSnapshot>,
    captured_at: Instant,
}

static FOCUSED_CACHE: Lazy<Mutex<FocusedCache>> = Lazy::new(|| {
    Mutex::new(FocusedCache {
        snapshot: None,
        captured_at: Instant::now() - Duration::from_secs(60),
    })
});

const FOCUS_CACHE_TTL: Duration = Duration::from_millis(250);

fn read_focused_window() -> Result<FocusedSnapshot> {
    {
        let guard = FOCUSED_CACHE.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(snap) = guard.snapshot.as_ref() {
            if guard.captured_at.elapsed() < FOCUS_CACHE_TTL {
                return Ok(snap.clone());
            }
        }
    }
    let snap = read_via_xdotool()?;
    let mut guard = FOCUSED_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    guard.snapshot = Some(snap.clone());
    guard.captured_at = Instant::now();
    Ok(snap)
}

pub(crate) fn focused_window_credential_signals() -> Option<(Option<String>, Option<String>, bool)>
{
    let snap = read_focused_window().ok()?;
    Some((snap.process_name, snap.window_title, false))
}

/// Run `xdotool <args>` and return trimmed stdout. Shared by the
/// focused-window reader and the window-under-cursor pick.
fn run_xdotool(args: &[&str]) -> Result<String> {
    if !command_on_path("xdotool") {
        return Err(AutomationError::BackendError {
            message: "xdotool not on PATH — install xdotool to use the AT-SPI backend".into(),
        });
    }
    let output = std::process::Command::new("xdotool")
        .args(args)
        .output()
        .map_err(|e| AutomationError::BackendError {
            message: format!("xdotool spawn failed: {e}"),
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        return Err(AutomationError::BackendError {
            message: format!("xdotool exited {}: {stderr}", output.status),
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Resolve the window under the cursor via
/// `xdotool getmouselocation --shell` (prints `X=.. Y=.. SCREEN=..
/// WINDOW=<id>` lines) plus name/pid lookups on the resolved id.
fn window_under_cursor() -> Result<ElementInfo> {
    use crate::automation::platform::shared::shell_vars::parse_shell_var;

    let out = run_xdotool(&["getmouselocation", "--shell"])?;
    let win_id = parse_shell_var(&out, "WINDOW").ok_or_else(|| AutomationError::BackendError {
        message: "xdotool getmouselocation: no WINDOW".into(),
    })?;
    let title = run_xdotool(&["getwindowname", &win_id])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let pid = run_xdotool(&["getwindowpid", &win_id])
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok());
    let process_name = pid.and_then(read_process_name_from_proc);
    Ok(ElementInfo {
        element_ref: ElementRef(format!("linux|window={win_id}")),
        name: title.clone(),
        automation_id: None,
        control_type: None,
        class_name: None,
        bounding_rect: None,
        is_enabled: true,
        is_focused: false,
        process_id: pid,
        process_name,
        window_title: title,
        children: None,
    })
}

fn read_via_xdotool() -> Result<FocusedSnapshot> {
    if !command_on_path("xdotool") {
        return Err(AutomationError::BackendError {
            message: "xdotool not on PATH — install xdotool to use the AT-SPI backend".into(),
        });
    }
    // `xdotool getactivewindow getwindowname getwindowpid` returns:
    //   line 1: window title
    //   line 2: pid
    let output = std::process::Command::new("xdotool")
        .args(["getactivewindow", "getwindowname", "getwindowpid"])
        .output()
        .map_err(|e| AutomationError::BackendError {
            message: format!("xdotool spawn failed: {e}"),
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        return Err(AutomationError::BackendError {
            message: format!("xdotool exited {}: {stderr}", output.status),
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut lines = stdout.lines();
    let window_title = lines
        .next()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let pid = lines.next().and_then(|s| s.trim().parse::<u32>().ok());
    let process_name = pid.and_then(read_process_name_from_proc);
    Ok(FocusedSnapshot {
        process_name,
        window_title,
        pid,
    })
}

fn read_process_name_from_proc(pid: u32) -> Option<String> {
    let path = format!("/proc/{pid}/comm");
    std::fs::read_to_string(&path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn snap_to_element_ref(snap: &FocusedSnapshot) -> ElementRef {
    let pid_part = snap.pid.map(|p| p.to_string()).unwrap_or_default();
    let title_part = snap.window_title.clone().unwrap_or_default();
    ElementRef(format!("linux|pid={pid_part}|title={title_part}"))
}

fn focused_to_element_info(snap: &FocusedSnapshot) -> ElementInfo {
    ElementInfo {
        element_ref: snap_to_element_ref(snap),
        name: snap.window_title.clone(),
        automation_id: None,
        control_type: None,
        class_name: None,
        bounding_rect: None,
        is_enabled: true,
        is_focused: true,
        process_id: snap.pid,
        process_name: snap.process_name.clone(),
        window_title: snap.window_title.clone(),
        children: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn focused_to_element_info_passes_metadata_through() {
        let snap = FocusedSnapshot {
            process_name: Some("firefox".into()),
            window_title: Some("Mozilla Firefox".into()),
            pid: Some(987),
        };
        let info = focused_to_element_info(&snap);
        assert_eq!(info.process_name.as_deref(), Some("firefox"));
        assert_eq!(info.process_id, Some(987));
        assert!(info.is_focused);
    }

    #[test]
    fn snap_to_element_ref_uses_linux_marker() {
        let snap = FocusedSnapshot {
            process_name: None,
            window_title: Some("Terminal".into()),
            pid: Some(42),
        };
        let r = snap_to_element_ref(&snap);
        assert!(r.0.starts_with("linux|"));
        assert!(r.0.contains("pid=42"));
    }

    #[test]
    fn no_input_is_ever_claimed() {
        let capabilities = AtspiBackend.capabilities();
        assert!(!capabilities.has_input_sim);
        assert!(!capabilities.operations.element_click);
        assert!(capabilities.linux_session.is_some());
    }
}

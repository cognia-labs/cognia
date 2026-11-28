use std::ffi::{CStr, CString, c_char, c_void};
use std::sync::Mutex;

use crate::automation::virtual_display::driver_macos;
use base64::Engine;

use crate::automation::backend::ApplicationScreenshot;
use crate::automation::types::{
    AutomationError, ElementInfo, ImageFormat, Rect, Result, Screenshot, ScreenshotOpts,
};

#[repr(C)]
struct NativeCaptureResult {
    bytes: *mut u8,
    length: usize,
    width: u32,
    height: u32,
    window_id: u32,
    display_id: u32,
    logical_x: f64,
    logical_y: f64,
    logical_width: f64,
    logical_height: f64,
    point_pixel_scale: f64,
    error: *mut c_char,
}

impl Default for NativeCaptureResult {
    fn default() -> Self {
        Self {
            bytes: std::ptr::null_mut(),
            length: 0,
            width: 0,
            height: 0,
            window_id: 0,
            display_id: 0,
            logical_x: 0.0,
            logical_y: 0.0,
            logical_width: 0.0,
            logical_height: 0.0,
            point_pixel_scale: 0.0,
            error: std::ptr::null_mut(),
        }
    }
}

unsafe extern "C" {
    fn cognia_sc_stream_start_window(
        process_id: i32,
        preferred_title: *const c_char,
        has_bounds: bool,
        logical_x: f64,
        logical_y: f64,
        logical_width: f64,
        logical_height: f64,
        result: *mut NativeCaptureResult,
    ) -> *mut c_void;
    fn cognia_sc_stream_capture_latest(
        stream: *mut c_void,
        result: *mut NativeCaptureResult,
    ) -> bool;
    fn cognia_sc_stream_stop(stream: *mut c_void);
    fn cognia_sc_capture_display(
        requested_display_id: u32,
        require_fresh_stream: bool,
        has_region: bool,
        region_x: f64,
        region_y: f64,
        region_width: f64,
        region_height: f64,
        result: *mut NativeCaptureResult,
    ) -> bool;
    fn cognia_sc_capture_result_free(result: *mut NativeCaptureResult);
}

struct NativeResultGuard(NativeCaptureResult);

impl Drop for NativeResultGuard {
    fn drop(&mut self) {
        unsafe {
            cognia_sc_capture_result_free(&mut self.0);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WindowCaptureKey {
    process_id: u32,
    title: Option<String>,
    bounds: Option<Rect>,
    display_id: Option<u32>,
    generation: u64,
}

impl WindowCaptureKey {
    fn from_hint(process_id: u32, window_hint: Option<&ElementInfo>) -> Self {
        Self {
            process_id,
            display_id: None,
            generation: 0,
            title: window_hint
                .and_then(|hint| hint.window_title.as_deref().or(hint.name.as_deref()))
                .map(str::to_owned),
            bounds: window_hint.and_then(|hint| hint.bounding_rect),
        }
    }
}

pub(super) struct ActiveWindowCapture {
    key: WindowCaptureKey,
    native: *mut c_void,
}

impl Drop for ActiveWindowCapture {
    fn drop(&mut self) {
        if !self.native.is_null() {
            unsafe {
                cognia_sc_stream_stop(self.native);
            }
            self.native = std::ptr::null_mut();
        }
    }
}

pub(super) fn capture_application_window(
    active: &Mutex<Option<ActiveWindowCapture>>,
    process_id: u32,
    window_hint: Option<&ElementInfo>,
    opts: &ScreenshotOpts,
) -> Result<ApplicationScreenshot> {
    if opts.region.is_some() || opts.monitor_id.is_some() {
        return Err(AutomationError::BackendError {
            message: "app-session screenshots capture the matched window and reject region/monitor overrides"
                .into(),
        });
    }
    if matches!(opts.format, Some(ImageFormat::Jpeg)) {
        return Err(AutomationError::BackendError {
            message: "app-session screenshots use lossless PNG evidence".into(),
        });
    }

    driver_macos::prepare_application(process_id).map_err(screen_off_error)?;
    let mut key = WindowCaptureKey::from_hint(process_id, window_hint);
    key.generation = driver_macos::generation();
    key.display_id = driver_macos::target()
        .map_err(screen_off_error)?
        .map(|g| g.display_id);
    if key.display_id.is_some() {
        key.bounds = None;
    } // the AX hint predates moving the window

    let mut slot = active.lock().map_err(|_| AutomationError::Internal {
        message: "ScreenCaptureKit stream cache lock poisoned".into(),
    })?;
    if slot.as_ref().is_some_and(|stream| stream.key != key) {
        slot.take();
    }
    if let Some(stream) = slot.as_ref() {
        let mut native = NativeResultGuard(NativeCaptureResult::default());
        let success = unsafe { cognia_sc_stream_capture_latest(stream.native, &mut native.0) };
        if success {
            let capture = verify_owned_capture(key.display_id, key.generation, &native.0)
                .and_then(|_| verify_window_geometry(key.bounds, &native.0))
                .and_then(|_| driver_macos::validate_session().map_err(screen_off_error))
                .and_then(|_| finish_capture(&native.0, true));
            if capture.is_err() {
                slot.take();
            }
            return capture;
        }
        slot.take();
    }

    let title = key
        .title
        .as_deref()
        .and_then(|title| CString::new(title).ok());
    let bounds = key.bounds;
    let mut native = NativeResultGuard(NativeCaptureResult::default());
    let stream = unsafe {
        cognia_sc_stream_start_window(
            i32::try_from(process_id).map_err(|_| AutomationError::BackendError {
                message: "application process id exceeds macOS pid range".into(),
            })?,
            title
                .as_ref()
                .map_or(std::ptr::null(), |value| value.as_ptr()),
            bounds.is_some(),
            bounds.map_or(0.0, |rect| f64::from(rect.x)),
            bounds.map_or(0.0, |rect| f64::from(rect.y)),
            bounds.map_or(0.0, |rect| f64::from(rect.width)),
            bounds.map_or(0.0, |rect| f64::from(rect.height)),
            &mut native.0,
        )
    };
    if stream.is_null() {
        return Err(native_error(&native.0));
    }
    let capture = match verify_owned_capture(key.display_id, key.generation, &native.0)
        .and_then(|_| verify_window_geometry(key.bounds, &native.0))
        .and_then(|_| finish_capture(&native.0, true))
    {
        Ok(capture) => capture,
        Err(error) => {
            unsafe {
                cognia_sc_stream_stop(stream);
            }
            return Err(error);
        }
    };
    *slot = Some(ActiveWindowCapture {
        key,
        native: stream,
    });
    Ok(capture)
}

/// AX exposes the destination rectangle while WindowServer can still be animating.
/// A stream created from that transient frame must not poison subsequent observations.
fn verify_window_geometry(expected: Option<Rect>, native: &NativeCaptureResult) -> Result<()> {
    if let Some(expected) = expected {
        let actual = Rect {
            x: round_to_i32(native.logical_x)?,
            y: round_to_i32(native.logical_y)?,
            width: round_to_i32(native.logical_width)?,
            height: round_to_i32(native.logical_height)?,
        };
        // A window stream keeps its configured buffer size until it is restarted.
        // Reject letterboxed/scaled frames after a resize or display-scale change.
        let scale = native.point_pixel_scale;
        if expected != actual
            || !scale.is_finite()
            || scale <= 0.0
            || (native.logical_width * scale).round() != f64::from(native.width)
            || (native.logical_height * scale).round() != f64::from(native.height)
        {
            return Err(AutomationError::StaleElement);
        }
    }
    Ok(())
}

pub fn capture_display(opts: &ScreenshotOpts) -> Result<Screenshot> {
    if matches!(opts.format, Some(ImageFormat::Jpeg)) {
        return Err(AutomationError::BackendError {
            message: "macOS ScreenCaptureKit screenshots use lossless PNG evidence".into(),
        });
    }
    // A display capture moves no window: "the frontmost app" is usually
    // Cognia itself, and an app the agent drives is moved when it is targeted
    // (tree reads, element resolves, window captures).
    let owned = driver_macos::target().map_err(screen_off_error)?;
    let generation = driver_macos::generation();
    let display_id = opts
        .monitor_id
        .as_deref()
        .map(str::parse::<u32>)
        .transpose()
        .map_err(|_| AutomationError::BackendError {
            message: "macOS monitor id is not a Core Graphics display id".into(),
        })?
        .unwrap_or_default();
    let display_id = select_display(owned.map(|g| g.display_id), display_id)?;
    let region = opts.region;
    let mut native = NativeResultGuard(NativeCaptureResult::default());
    let success = unsafe {
        cognia_sc_capture_display(
            display_id,
            owned.is_some(),
            region.is_some(),
            region.map_or(0.0, |rect| f64::from(rect.x)),
            region.map_or(0.0, |rect| f64::from(rect.y)),
            region.map_or(0.0, |rect| f64::from(rect.width)),
            region.map_or(0.0, |rect| f64::from(rect.height)),
            &mut native.0,
        )
    };
    if !success {
        let error = native_error(&native.0);
        if owned.is_some() {
            driver_macos::invalidate(format!("capture_failure: {error}"));
        }
        return Err(error);
    }
    verify_display((display_id != 0).then_some(display_id), native.0.display_id)?;
    verify_owned_capture(owned.map(|g| g.display_id), generation, &native.0)?;
    if owned.is_some()
        && (driver_macos::target().map_err(screen_off_error)? != owned
            || driver_macos::generation() != generation)
    {
        return Err(screen_off_error(
            "capture_failure: owned display changed during capture",
        ));
    }
    driver_macos::validate_session().map_err(screen_off_error)?;
    Ok(finish_capture(&native.0, false)?.screenshot)
}

/// One whole display, as the user sees it, for the region picker's freeze.
///
/// Unlike [`capture_display`] this never targets the agent's screen-off
/// virtual display — the user is pointing at their own screen — and it hands
/// the PNG back as bytes instead of base64, because the overlay loads it
/// directly and a 5K frame is too large to round-trip through a string.
pub struct UserDisplayCapture {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub display_id: u32,
    /// The display's frame in global logical points (top-left origin).
    pub logical_x: f64,
    pub logical_y: f64,
    pub logical_width: f64,
    pub logical_height: f64,
}

pub fn capture_user_display(display_id: u32) -> Result<UserDisplayCapture> {
    let mut native = NativeResultGuard(NativeCaptureResult::default());
    let success = unsafe {
        cognia_sc_capture_display(display_id, false, false, 0.0, 0.0, 0.0, 0.0, &mut native.0)
    };
    if !success {
        return Err(native_error(&native.0));
    }
    let result = &native.0;
    verify_display(Some(display_id), result.display_id)?;
    if result.bytes.is_null()
        || result.length == 0
        || result.width == 0
        || result.height == 0
        || !result.point_pixel_scale.is_finite()
        || result.point_pixel_scale <= 0.0
        || !result.logical_width.is_finite()
        || !result.logical_height.is_finite()
        || result.logical_width <= 0.0
        || result.logical_height <= 0.0
    {
        return Err(AutomationError::BackendError {
            message: "ScreenCaptureKit returned an incomplete display frame".into(),
        });
    }
    let png = unsafe { std::slice::from_raw_parts(result.bytes, result.length) }.to_vec();
    Ok(UserDisplayCapture {
        png,
        width: result.width,
        height: result.height,
        display_id: result.display_id,
        logical_x: result.logical_x,
        logical_y: result.logical_y,
        logical_width: result.logical_width,
        logical_height: result.logical_height,
    })
}

fn screen_off_error(error: impl std::fmt::Display) -> AutomationError {
    AutomationError::BackendError {
        message: error.to_string(),
    }
}

fn select_display(owned: Option<u32>, requested: u32) -> Result<u32> {
    match owned {
        Some(id) if requested == 0 || requested == id => Ok(id),
        Some(_) => Err(screen_off_error(
            "capture_failure: screen-off rejects another display target",
        )),
        None => Ok(requested),
    }
}

fn verify_display(expected: Option<u32>, actual: u32) -> Result<()> {
    if expected.is_some_and(|id| id != actual) {
        return Err(screen_off_error(
            "capture_failure: ScreenCaptureKit returned a different display",
        ));
    }
    Ok(())
}

fn verify_owned_capture(
    expected: Option<u32>,
    generation: u64,
    native: &NativeCaptureResult,
) -> Result<()> {
    verify_display(expected, native.display_id)?;
    if let Some(id) = expected {
        let current = driver_macos::target().map_err(screen_off_error)?;
        if current.map(|g| g.display_id) != Some(id) || driver_macos::generation() != generation {
            return Err(screen_off_error(
                "capture_failure: owned display generation changed",
            ));
        }
        if native.point_pixel_scale != 1.0
            || f64::from(native.width) != native.logical_width
            || f64::from(native.height) != native.logical_height
        {
            return Err(screen_off_error(
                "capture_failure: expected 1x virtual-display geometry",
            ));
        }
    }
    Ok(())
}

fn finish_capture(
    native: &NativeCaptureResult,
    require_window: bool,
) -> Result<ApplicationScreenshot> {
    if native.bytes.is_null()
        || native.length == 0
        || native.width == 0
        || native.height == 0
        || (require_window && native.window_id == 0)
        || !native.point_pixel_scale.is_finite()
        || native.point_pixel_scale <= 0.0
    {
        return Err(AutomationError::BackendError {
            message: "ScreenCaptureKit returned incomplete surface evidence".into(),
        });
    }

    let png = unsafe { std::slice::from_raw_parts(native.bytes, native.length) };
    Ok(ApplicationScreenshot {
        screenshot: Screenshot {
            bytes: base64::engine::general_purpose::STANDARD.encode(png),
            width: native.width,
            height: native.height,
            captured_at: unix_time_millis(),
            format: ImageFormat::Png,
            source_width: None,
            source_height: None,
        },
        window_id: (native.window_id != 0).then(|| u64::from(native.window_id)),
        display_id: (native.display_id != 0).then(|| native.display_id.to_string()),
        logical_bounds: Rect {
            x: round_to_i32(native.logical_x)?,
            y: round_to_i32(native.logical_y)?,
            width: round_to_i32(native.logical_width)?,
            height: round_to_i32(native.logical_height)?,
        },
        scale_factor: native.point_pixel_scale,
    })
}

fn native_error(native: &NativeCaptureResult) -> AutomationError {
    let message = if native.error.is_null() {
        "ScreenCaptureKit failed without an error".into()
    } else {
        unsafe { CStr::from_ptr(native.error) }
            .to_string_lossy()
            .into_owned()
    };
    AutomationError::BackendError { message }
}

fn round_to_i32(value: f64) -> Result<i32> {
    if !value.is_finite() || value < f64::from(i32::MIN) || value > f64::from(i32::MAX) {
        return Err(AutomationError::BackendError {
            message: "ScreenCaptureKit returned an invalid logical window rectangle".into(),
        });
    }
    Ok(value.round() as i32)
}

fn unix_time_millis() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};

    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn animated_window_geometry_is_rejected_before_caching_a_stream() {
        let expected = Rect {
            x: 60,
            y: 100,
            width: 600,
            height: 392,
        };
        let mut native = NativeCaptureResult {
            width: 1200,
            height: 784,
            logical_x: -890.0,
            logical_y: 100.0,
            logical_width: 600.0,
            logical_height: 392.0,
            point_pixel_scale: 2.0,
            ..NativeCaptureResult::default()
        };
        assert!(matches!(
            verify_window_geometry(Some(expected), &native),
            Err(AutomationError::StaleElement)
        ));
        assert!(verify_window_geometry(None, &native).is_ok());
        native.logical_x = 60.0;
        assert!(verify_window_geometry(Some(expected), &native).is_ok());
        native.width = 600;
        assert!(matches!(
            verify_window_geometry(Some(expected), &native),
            Err(AutomationError::StaleElement)
        ));
    }

    #[test]
    fn virtual_display_capture_never_falls_back_to_another_screen() {
        assert_eq!(select_display(Some(42), 0).unwrap(), 42);
        assert_eq!(select_display(Some(42), 42).unwrap(), 42);
        assert!(select_display(Some(42), 99).is_err());
        assert!(verify_display(Some(42), 99).is_err());
        assert!(verify_display(Some(42), 42).is_ok());
    }

    #[test]
    fn rejects_non_finite_native_coordinates() {
        let error = round_to_i32(f64::NAN).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("invalid logical window rectangle")
        );
    }

    #[test]
    fn rounds_screen_capture_kit_points() {
        assert_eq!(round_to_i32(-100.4).unwrap(), -100);
        assert_eq!(round_to_i32(501.6).unwrap(), 502);
    }

    #[test]
    fn active_stream_key_is_bound_to_the_exact_ax_window_surface() {
        let hint = ElementInfo {
            element_ref: crate::automation::types::ElementRef("window".into()),
            name: Some("Document".into()),
            automation_id: None,
            control_type: Some("AXWindow".into()),
            class_name: None,
            bounding_rect: Some(Rect {
                x: -100,
                y: 20,
                width: 800,
                height: 600,
            }),
            is_enabled: true,
            is_focused: true,
            process_id: Some(42),
            process_name: Some("TextEdit".into()),
            window_title: Some("Document".into()),
            children: None,
        };
        let key = WindowCaptureKey::from_hint(42, Some(&hint));

        assert_eq!(key, WindowCaptureKey::from_hint(42, Some(&hint)));
        assert_ne!(key, WindowCaptureKey::from_hint(43, Some(&hint)));

        let mut moved = hint.clone();
        moved.bounding_rect.as_mut().unwrap().x = -99;
        assert_ne!(key, WindowCaptureKey::from_hint(42, Some(&moved)));
    }

    #[test]
    fn application_capture_entry_point_rejects_display_overrides() {
        let active = Mutex::new(None);
        let opts = ScreenshotOpts {
            monitor_id: Some("1".into()),
            ..ScreenshotOpts::default()
        };

        let error = capture_application_window(&active, 42, None, &opts).unwrap_err();

        assert!(
            error
                .to_string()
                .contains("reject region/monitor overrides")
        );
    }

    #[test]
    #[ignore = "requires a signed macOS process with Screen Recording permission"]
    fn captures_a_live_application_window() {
        use crate::automation::backend::AutomationBackend;
        use crate::automation::session::ResolvedApplication;
        use crate::automation::types::TreeOpts;

        let process_id = std::env::var("COGNIA_SCK_TEST_PID")
            .expect("set COGNIA_SCK_TEST_PID to a one-window application")
            .parse()
            .expect("COGNIA_SCK_TEST_PID must be a u32");
        let backend = super::super::AxBackend::new().unwrap();
        let application = ResolvedApplication {
            bundle_id: None,
            path: None,
            display_name: "ScreenCaptureKit fixture".into(),
            process_id,
        };
        let roots = backend
            .read_application_tree(&application, TreeOpts::default())
            .unwrap();
        let capture = backend
            .screenshot_application(&application, roots.first(), ScreenshotOpts::default())
            .unwrap();
        assert!(capture.window_id.is_some());
        assert!(capture.screenshot.width > 0);
        assert!(capture.screenshot.height > 0);
        assert!(!capture.screenshot.bytes.is_empty());
    }
}

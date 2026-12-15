//! Linux half of the region picker (X11 and Wayland).
//!
//! - **X11:** captures the monitor under the pointer via `xcap`, enumerates
//!   top-level windows in `_NET_CLIENT_LIST_STACKING` z-order via
//!   `xcap::Window::all()`, and uses Cognia's overlay window for window
//!   snapping, free-rectangle dragging, and in-place confirmation. Control
//!   snapping stays off until AT-SPI compatibility is verified across toolkits.
//! - **Wayland:** invokes the interactive XDG Screenshot Portal
//!   (`org.freedesktop.portal.Screenshot`, `interactive: true`) over session
//!   D-Bus. The compositor presents its native region/window selector and
//!   returns a `file://` URI; cancelling inside the portal maps cleanly to
//!   `PortalCapture::Cancelled`, and cancelling from Cognia calls
//!   `org.freedesktop.portal.Request.Close` on the active request path.

use std::collections::HashMap;
use std::time::Duration;

use enigo::{Enigo, Mouse, Settings};
use futures_util::StreamExt;
use tokio::sync::watch;
use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};
use zbus::{Connection, Proxy};

use super::super::frame::{encode_portal_image, FrozenFrame};
use super::super::geometry::{DesktopPoint, DisplayGeometry, WindowSnapshot};
use super::super::pins::{LivePin, PinLookupFailure};
use super::super::probe::{ElementHit, ElementProbe};
use super::super::reference::DesktopElementReference;
use super::super::{PickError, PlatformCapabilities, PortalCapture};
use super::linux_logic::{
    build_x11_display_geometry, capabilities_for_session, detect_session_kind, file_uri_to_path,
    parse_portal_response, portal_request_path, sanitize_scale_factor, select_x11_monitor_index,
    snapshot_from_raw, xcap_monitor_physical_rect, LinuxSessionKind, PortalResponse, RawX11Window,
};
use crate::automation::types::Rect;

const PORTAL_DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const SCREENSHOT_INTERFACE: &str = "org.freedesktop.portal.Screenshot";
const REQUEST_INTERFACE: &str = "org.freedesktop.portal.Request";
const PORTAL_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const PORTAL_CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

fn current_session_kind() -> LinuxSessionKind {
    detect_session_kind(
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
        std::env::var("DISPLAY").ok().as_deref(),
    )
}

pub fn capabilities() -> PlatformCapabilities {
    capabilities_for_session(current_session_kind())
}

pub fn uses_system_portal() -> bool {
    current_session_kind() == LinuxSessionKind::Wayland
}

pub fn cursor_position() -> Option<DesktopPoint> {
    if current_session_kind() != LinuxSessionKind::X11 {
        return None;
    }
    let enigo = Enigo::new(&Settings::default()).ok()?;
    let (x, y) = enigo.location().ok()?;
    Some(DesktopPoint {
        x: f64::from(x),
        y: f64::from(y),
    })
}

pub fn freeze_display_at(point: DesktopPoint) -> Result<(DisplayGeometry, FrozenFrame), PickError> {
    match current_session_kind() {
        LinuxSessionKind::Headless => return Err(PickError::Unsupported),
        LinuxSessionKind::Wayland => {
            return Err(PickError::capture_failed(
                "Wayland uses the system screenshot portal instead of overlay freeze",
            ));
        }
        LinuxSessionKind::X11 => {}
    }

    let failed = |error: xcap::XCapError| PickError::capture_failed(error.to_string());
    let monitors = xcap::Monitor::all().map_err(failed)?;
    if monitors.is_empty() {
        return Err(PickError::capture_failed("no X11 monitor available"));
    }
    // `xcap` on Linux divides `Monitor::{x,y,width,height}` by `scale_factor` and
    // multiplies `Monitor::from_point` inputs by `scale_factor`, whereas `enigo`,
    // `Window::all()`, `capture_image()`, and Tauri overlay bounds use physical
    // X11 pixels. Convert every monitor back to physical coordinates once so
    // monitor selection, overlay placement, window snapping, and cropping share
    // one coordinate space (F14).
    let mut physical_monitors = Vec::with_capacity(monitors.len());
    let mut selection_scale = 1.0;
    for monitor in &monitors {
        let scale = sanitize_scale_factor(monitor.scale_factor().ok());
        selection_scale = scale;
        let rect = xcap_monitor_physical_rect(
            monitor.x().map_err(failed)?,
            monitor.y().map_err(failed)?,
            monitor.width().map_err(failed)?,
            monitor.height().map_err(failed)?,
            scale,
            None,
        )?;
        physical_monitors.push((rect, monitor.is_primary().unwrap_or(false)));
    }
    let selected_idx = select_x11_monitor_index(&physical_monitors, point, selection_scale)
        .ok_or_else(|| PickError::capture_failed("no X11 monitor available"))?;
    let monitor = &monitors[selected_idx];
    let x = monitor.x().map_err(failed)?;
    let y = monitor.y().map_err(failed)?;
    let width = monitor.width().map_err(failed)?;
    let height = monitor.height().map_err(failed)?;
    let scale = sanitize_scale_factor(monitor.scale_factor().ok());
    let image = monitor.capture_image().map_err(failed)?;
    let geometry = build_x11_display_geometry(
        monitor.id().map_err(failed)?.to_string(),
        x,
        y,
        width,
        height,
        scale,
        image.width(),
        image.height(),
    )?;
    Ok((geometry, FrozenFrame::from_rgba(image)))
}

pub fn list_windows(display: &DisplayGeometry, own_pid: u32) -> Vec<WindowSnapshot> {
    if current_session_kind() != LinuxSessionKind::X11 {
        return Vec::new();
    }
    let Ok(windows) = xcap::Window::all() else {
        return Vec::new();
    };
    windows
        .into_iter()
        .filter_map(|window| {
            let id = u64::from(window.id().ok()?);
            let x = window.x().ok()?;
            let y = window.y().ok()?;
            let width = i32::try_from(window.width().ok()?).ok()?;
            let height = i32::try_from(window.height().ok()?).ok()?;
            let raw = RawX11Window {
                id,
                pid: window.pid().unwrap_or(0),
                app_name: window.app_name().ok().filter(|name| !name.is_empty()),
                title: window.title().ok().filter(|title| !title.is_empty()),
                bounds: Rect {
                    x,
                    y,
                    width,
                    height,
                },
                minimized: window.is_minimized().unwrap_or(false),
            };
            snapshot_from_raw(raw, display.desktop_bounds, own_pid)
        })
        .collect()
}

pub async fn capture_portal(mut cancel: watch::Receiver<bool>) -> Result<PortalCapture, PickError> {
    if current_session_kind() != LinuxSessionKind::Wayland {
        return Err(PickError::Unsupported);
    }
    if *cancel.borrow() {
        return Ok(PortalCapture::Cancelled);
    }
    let connection = Connection::session()
        .await
        .map_err(|error| PickError::capture_failed(format!("session dbus: {error}")))?;
    let unique_name = connection
        .unique_name()
        .ok_or_else(|| PickError::capture_failed("dbus connection has no unique name"))?
        .as_str()
        .to_string();
    let handle_token = format!("cognia_region_{}", uuid::Uuid::new_v4().simple());
    let predicted_path = portal_request_path(&unique_name, &handle_token)
        .ok_or_else(|| PickError::capture_failed("could not construct portal request path"))?;
    let predicted_object_path = OwnedObjectPath::try_from(predicted_path.clone())
        .map_err(|error| PickError::capture_failed(format!("portal request path: {error}")))?;

    let mut request_proxy: Proxy<'static> = Proxy::new_owned(
        connection.clone(),
        PORTAL_DESTINATION,
        predicted_object_path,
        REQUEST_INTERFACE,
    )
    .await
    .map_err(|error| PickError::capture_failed(format!("portal request proxy: {error}")))?;
    let mut responses = request_proxy
        .receive_signal("Response")
        .await
        .map_err(|error| PickError::capture_failed(format!("portal response stream: {error}")))?;

    let screenshot_proxy: Proxy<'static> = Proxy::new_owned(
        connection.clone(),
        PORTAL_DESTINATION,
        PORTAL_PATH,
        SCREENSHOT_INTERFACE,
    )
    .await
    .map_err(|error| PickError::capture_failed(format!("screenshot portal proxy: {error}")))?;

    let mut options: HashMap<&str, Value<'_>> = HashMap::new();
    options.insert("handle_token", Value::from(handle_token.as_str()));
    options.insert("modal", Value::from(true));
    options.insert("interactive", Value::from(true));

    // Re-check cancellation right before invoking the interactive system portal
    // so a cancel arriving during D-Bus setup never pops up a stale portal dialog (F15).
    if *cancel.borrow() {
        return Ok(PortalCapture::Cancelled);
    }

    let reply = screenshot_proxy
        .call_method("Screenshot", &("", options))
        .await
        .map_err(|error| PickError::capture_failed(format!("screenshot portal call: {error}")))?;
    let returned_path: OwnedObjectPath = reply
        .body()
        .deserialize()
        .map_err(|error| PickError::capture_failed(format!("portal request handle: {error}")))?;

    if returned_path.as_str() != predicted_path {
        request_proxy = Proxy::new_owned(
            connection.clone(),
            PORTAL_DESTINATION,
            returned_path,
            REQUEST_INTERFACE,
        )
        .await
        .map_err(|error| PickError::capture_failed(format!("portal request rebind: {error}")))?;
        responses = request_proxy
            .receive_signal("Response")
            .await
            .map_err(|error| {
                PickError::capture_failed(format!("portal response stream rebind: {error}"))
            })?;
    }

    let message = tokio::select! {
        biased;
        _ = wait_for_cancel(&mut cancel) => {
            let _ = tokio::time::timeout(
                PORTAL_CLOSE_TIMEOUT,
                request_proxy.call_method("Close", &()),
            ).await;
            return Ok(PortalCapture::Cancelled);
        }
        next = responses.next() => {
            next.ok_or_else(|| PickError::capture_failed("portal response stream closed"))?
        }
        _ = tokio::time::sleep(PORTAL_TIMEOUT) => {
            let _ = tokio::time::timeout(
                PORTAL_CLOSE_TIMEOUT,
                request_proxy.call_method("Close", &()),
            ).await;
            return Err(PickError::capture_failed("screenshot portal timed out"));
        }
    };

    let (code, results): (u32, HashMap<String, OwnedValue>) = message
        .body()
        .deserialize()
        .map_err(|error| PickError::capture_failed(format!("portal response payload: {error}")))?;
    let uri = results
        .get("uri")
        .and_then(|value| String::try_from(value.clone()).ok());

    match parse_portal_response(code, uri) {
        PortalResponse::Cancelled => Ok(PortalCapture::Cancelled),
        PortalResponse::Error { code } => Err(PickError::capture_failed(format!(
            "screenshot portal failed with response code {code}"
        ))),
        PortalResponse::Success { uri } => {
            let path = file_uri_to_path(&uri)?;
            let bytes = tokio::fs::read(&path).await.map_err(|error| {
                PickError::capture_failed(format!("read portal screenshot: {error}"))
            })?;
            let image = tokio::task::spawn_blocking(move || encode_portal_image(&bytes))
                .await
                .map_err(|error| {
                    PickError::capture_failed(format!("portal image task: {error}"))
                })??;
            Ok(PortalCapture::Image(image))
        }
    }
}

async fn wait_for_cancel(cancel: &mut watch::Receiver<bool>) {
    if *cancel.borrow() {
        return;
    }
    while cancel.changed().await.is_ok() {
        if *cancel.borrow() {
            return;
        }
    }
    std::future::pending::<()>().await;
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
    fn no_probe_reports_no_element_and_refuses_references() {
        let mut probe = NoProbe;
        let window = WindowSnapshot {
            id: 1,
            pid: 42,
            app_name: Some("Firefox".into()),
            bundle_id: None,
            title: Some("Cognia".into()),
            bounds: Rect {
                x: 0,
                y: 0,
                width: 800,
                height: 600,
            },
            selectable: true,
        };
        assert!(probe
            .element_at(&window, DesktopPoint { x: 10.0, y: 10.0 })
            .is_none());
        assert_eq!(
            probe.reference_at(&window, DesktopPoint { x: 10.0, y: 10.0 }, false),
            Err(PickError::Unsupported)
        );
        assert_eq!(describe_pin("ael1:x"), Err(PinLookupFailure::Unsupported));
    }

    #[tokio::test]
    async fn wait_for_cancel_returns_immediately_when_already_signalled() {
        let (tx, mut rx) = watch::channel(false);
        tx.send(true).unwrap();
        wait_for_cancel(&mut rx).await;
    }
}

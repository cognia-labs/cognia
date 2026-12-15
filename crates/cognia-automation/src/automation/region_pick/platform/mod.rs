//! Per-platform halves of the region picker. Each target compiles exactly one
//! of them; the rest of the module only calls these eight functions.
//!
//! - **macOS & Windows:** freeze the display under the pointer, snap to
//!   controls and windows, and confirm in place on the overlay.
//! - **Linux (X11):** freeze the display via `xcap`, snap to windows from
//!   `_NET_CLIENT_LIST_STACKING`, and draw free rectangles on the overlay
//!   (control snapping stays off until AT-SPI compatibility is verified).
//! - **Linux (Wayland):** invoke the interactive XDG Screenshot Portal over
//!   D-Bus and deliver the resulting image through the same draft path.

pub(crate) mod linux_logic;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub(super) use macos::{
    capabilities, capture_portal, cursor_position, describe_pin, freeze_display_at, list_windows,
    new_probe, uses_system_portal,
};

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub(super) use windows::{
    capabilities, capture_portal, cursor_position, describe_pin, freeze_display_at, list_windows,
    new_probe, uses_system_portal,
};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub(super) use linux::{
    capabilities, capture_portal, cursor_position, describe_pin, freeze_display_at, list_windows,
    new_probe, uses_system_portal,
};

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod unsupported;
#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub(super) use unsupported::{
    capabilities, capture_portal, cursor_position, describe_pin, freeze_display_at, list_windows,
    new_probe, uses_system_portal,
};

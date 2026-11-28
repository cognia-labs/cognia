//! Per-platform halves of the region picker. Each target compiles exactly one
//! of them; the rest of the module only calls these six functions.
//!
//! Linux is deliberately unsupported in this version (plan D2): the module
//! reports it in [`capabilities`], every function refuses, and the shell
//! hides the entry points. The research for an X11 window-stack path and a
//! Wayland screenshot-portal path is kept in
//! `docs/research/2026-11-17-desktop-region-picker-feasibility.md`.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub(super) use macos::{
    capabilities, cursor_position, describe_pin, freeze_display_at, list_windows, new_probe,
};

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub(super) use windows::{
    capabilities, cursor_position, describe_pin, freeze_display_at, list_windows, new_probe,
};

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod unsupported;
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(super) use unsupported::{
    capabilities, cursor_position, describe_pin, freeze_display_at, list_windows, new_probe,
};

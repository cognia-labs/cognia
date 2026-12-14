//! Artifact Apps on the desktop host (ADR-0261 §5–§6; plan
//! `docs/plans/2026-11-25-artifact-desktop-apps.md`, "原生侧实施", decisions
//! D1, D3, D4 and D7).
//!
//! An installed Artifact App is an OS entry (managed by
//! `cognia-desktop-entries`) whose launcher opens
//! `cognia://artifact-app/<installId>` in the running host. This crate owns
//! the policy around that:
//!
//! - [`launch_url`]: the strict parse every launch path shares.
//! - [`queue`]: the launch queue (16 installs, 2 minutes, de-duplicated)
//!   that cold launches (`RunEvent::Opened` before `Ready`, plus the
//!   `get_current()` backstop) and warm launches feed.
//! - [`leases`]: run leases binding an `artifact-app-<opaque>` window to an
//!   install, a publication and an account session; at most 4 windows.
//! - [`bridge`] and [`storage`]: the storage bridge from an app window to
//!   the main window (5 s deadlines, 8 in flight, the last 128 request ids).
//! - [`locator`]: install id ↔ entry, the launcher's Info.plist keys, at
//!   most 20 installs per account, and the launch check against the receipt.
//! - [`host`]: [`ArtifactApps`], the authorisation state machine that ties
//!   them together and enforces who may call what.
//! - `commands` (feature `tauri-host`): the `artifact_app_*` Tauri commands
//!   and the adapters `src-tauri` calls.
//!
//! `native/macos/cognia-app-launcher.c` is the launcher itself, built by
//! `scripts/build/build-entry-launcher.mjs`.

pub mod bridge;
#[cfg(feature = "tauri-host")]
pub mod commands;
pub mod dto;
pub mod error;
pub mod host;
pub mod ids;
pub mod launch_url;
pub mod leases;
pub mod limits;
pub mod locator;
pub mod queue;
pub mod storage;

pub use error::{ArtifactAppError, Result};
pub use host::ArtifactApps;
pub use ids::{
    is_app_window_label, AccountSession, AppWindowLabel, HostRequestId, InstallId, LaunchId,
    PublicationId, APP_WINDOW_LABEL_PREFIX, MAIN_WINDOW_LABEL,
};
pub use launch_url::{is_launch_url, launch_url, parse_launch_url};
pub use locator::{launcher_beside, Locator, LAUNCHER_FILE_NAME};
pub use queue::LaunchSource;
